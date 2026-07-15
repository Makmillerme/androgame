import { BIN, VERSION } from "@yume-chan/fetch-scrcpy-server";
import { getSettings } from "./settings-store.js";
import {
  AdbScrcpyClient,
  AdbScrcpyOptions3_3,
} from "@yume-chan/adb-scrcpy";
import { DefaultServerPath } from "@yume-chan/scrcpy";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import {
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  AndroidKeyEventMeta,
  AndroidScreenPowerMode,
  ScrcpyInstanceId,
  ScrcpyPointerId,
} from "@yume-chan/scrcpy";

let activeSession = null;
let connectedSerial = null;
let connectGeneration = 0;
let sessionStartChain = Promise.resolve();
/** In-memory JAR cache — avoid disk read on every reconnect/restart. */
let cachedServerBinary = null;
/** Skip ADB pushServer when jar already pushed for this serial in-process. */
let serverPushedForSerial = null;

/** Settle time after kill — Qualcomm encoder / DisplayManager abort if restarted instantly. */
const POST_KILL_SETTLE_MS = 450;
const RETRY_SETTLE_MS = 750;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadServerBinary() {
  if (cachedServerBinary) return cachedServerBinary;

  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { existsSync } = await import("node:fs");
  const { app } = await import("electron");

  const candidates = [
    join(app.getAppPath(), "resources", "scrcpy-server.jar"),
    join(process.cwd(), "resources", "scrcpy-server.jar"),
    fileURLToPath(BIN),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedServerBinary = await readFile(candidate);
      return cachedServerBinary;
    }
  }

  throw new Error("scrcpy-server.jar not found. Run npm install.");
}

async function killStaleScrcpyServers(adb) {
  try {
    await adb.subprocess.noneProtocol.spawnWait([
      "sh",
      "-c",
      // Double pkill + short sleep: first instance often exits async after client.close().
      "pkill -9 -f com.genymobile.scrcpy.Server 2>/dev/null; sleep 0.25; pkill -9 -f com.genymobile.scrcpy.Server 2>/dev/null || true",
    ]);
  } catch {
    // Best-effort cleanup for leftover server processes.
  }
}

async function pushServerJar(adb, serial) {
  const serverBuffer = await loadServerBinary();
  await AdbScrcpyClient.pushServer(
    adb,
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(serverBuffer));
        controller.close();
      },
    }),
    DefaultServerPath,
  );
  serverPushedForSerial = serial;
}

function buildScrcpyOptions() {
  const settings = getSettings();
  const scrcpyOptions = {
    maxFps: settings.maxFps,
    videoBitRate: settings.videoBitRate,
    videoCodec: settings.videoCodec,
    // Shorter I-frame gap aids recovery after hiccups without changing bitrate.
    // Do NOT force bitrate-mode=CBR — on OnePlus/Snapdragon it milks quality,
    // spikes measured bitrate, and tanks decoder FPS.
    videoCodecOptions: "i-frame-interval=2",
    // Default OFF — Opus adds phone encode + USB; enable via settings.
    audio: !!settings.audioEnabled,
    audioCodec: "opus",
    audioBitRate: 128_000,
    stayAwake: true,
    sendFrameMeta: true,
    control: true,
    scid: ScrcpyInstanceId.random(),
    tunnelForward: true,
  };
  if (settings.maxSize > 0) {
    scrcpyOptions.maxSize = settings.maxSize;
  }
  return new AdbScrcpyOptions3_3(scrcpyOptions, { version: VERSION });
}

function isPrematureExitError(error) {
  if (!error) return false;
  if (Array.isArray(error.output)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("exited prematurely");
}

/**
 * Start scrcpy with one retry on Aborted / premature exit.
 * Fresh scid + re-push on retry — Android 16 often aborts a too-fast restart.
 */
async function startScrcpyClient(adb, serial) {
  const attempt = async (forcePush) => {
    if (forcePush || serverPushedForSerial !== serial) {
      await pushServerJar(adb, serial);
    }
    const options = buildScrcpyOptions();
    return AdbScrcpyClient.start(adb, DefaultServerPath, options);
  };

  try {
    return await attempt(false);
  } catch (error) {
    serverPushedForSerial = null;
    if (!isPrematureExitError(error)) throw error;

    console.warn(
      "[androgame] scrcpy start aborted — retrying after kill + re-push",
      error?.output ?? error?.message,
    );
    await killStaleScrcpyServers(adb);
    await delay(RETRY_SETTLE_MS);
    return attempt(true);
  }
}

function isGenerationStale(generation) {
  return generation !== connectGeneration;
}

export function getActiveSession() {
  return activeSession;
}

export function getConnectedSerial() {
  return connectedSerial;
}

async function stopSessionInternal() {
  if (!activeSession) return;

  const session = activeSession;
  // Restore panel before tearing down control channel.
  if (session.screenPowerOff && session.client?.controller) {
    try {
      await session.client.controller.setScreenPowerMode(
        AndroidScreenPowerMode.Normal,
      );
    } catch {
      /* ignore — device may already be gone */
    }
  }
  activeSession = null;
  connectedSerial = null;
  session.sizeDispose?.();
  await session.client.close().catch(() => {});
}

async function startSessionInternal(adb, serial, opts = {}) {
  const alreadyCleaned = opts.alreadyCleaned === true;
  const generation = ++connectGeneration;

  if (activeSession && connectedSerial === serial) {
    return activeSession;
  }

  // After restartSession we already stopped/killed/settled — do not kill again
  // immediately before start (that wiped the settle delay and caused Aborted).
  if (!alreadyCleaned && (activeSession || connectedSerial !== serial)) {
    await stopSessionInternal();
    await killStaleScrcpyServers(adb);
    await delay(POST_KILL_SETTLE_MS);
  }

  if (isGenerationStale(generation)) {
    throw new Error("Connection superseded");
  }

  let client;
  try {
    client = await startScrcpyClient(adb, serial);
  } catch (error) {
    serverPushedForSerial = null;
    throw error;
  }

  if (isGenerationStale(generation)) {
    await client.close().catch(() => {});
    throw new Error("Connection superseded");
  }

  void client.output
    .pipeTo(
      new WritableStream({
        write(line) {
          console.log("[scrcpy]", line);
        },
      }),
    )
    .catch((error) => {
      console.error(
        "[androgame:error] scrcpy.output",
        JSON.stringify(
          {
            scope: "scrcpy.output",
            at: new Date().toISOString(),
            error:
              error instanceof Error
                ? { name: error.name, message: error.message, stack: error.stack }
                : String(error),
          },
          null,
          2,
        ),
      );
    });

  const videoStreamInfo = await client.videoStream;

  if (isGenerationStale(generation)) {
    await client.close().catch(() => {});
    throw new Error("Connection superseded");
  }

  let videoWidth = videoStreamInfo?.width ?? 0;
  let videoHeight = videoStreamInfo?.height ?? 0;

  const sizeDispose = videoStreamInfo?.sizeChanged(({ width, height }) => {
    videoWidth = width;
    videoHeight = height;
    activeSession?.onSizeChanged?.(width, height);
  });

  connectedSerial = serial;
  activeSession = {
    client,
    videoStreamInfo,
    videoWidth,
    videoHeight,
    sizeDispose,
    onSizeChanged: null,
    screenPowerOff: false,
    getVideoSize() {
      // Prefer live sizeChanged values; videoStreamInfo.width can stay 0 while
      // stream is already running — injectTouch with 0 dims silently fails.
      return {
        width: videoWidth || videoStreamInfo?.width || 0,
        height: videoHeight || videoStreamInfo?.height || 0,
      };
    },
  };

  return activeSession;
}

export async function startSession(adb, serial) {
  const task = sessionStartChain
    .catch(() => {})
    .then(() => startSessionInternal(adb, serial));
  sessionStartChain = task.then(
    () => {},
    () => {},
  );
  return task;
}

export async function restartSession(adb, serial) {
  const task = sessionStartChain
    .catch(() => {})
    .then(async () => {
      await stopSessionInternal();
      await killStaleScrcpyServers(adb);
      // Encoder / app_process needs settle time; instant restart → "Aborted".
      await delay(POST_KILL_SETTLE_MS);
      // Force re-push after stop — skipping push on restart correlated with
      // permanent settings:update Aborted on Android 16 (OnePlus).
      serverPushedForSerial = null;
      return startSessionInternal(adb, serial, { alreadyCleaned: true });
    });
  sessionStartChain = task.then(
    () => {},
    () => {},
  );
  return task;
}

export async function stopSession() {
  connectGeneration++;
  await stopSessionInternal();
}

function resolveTouchPayload(message, width, height) {
  return {
    action: message.action,
    pointerId: message.pointerId ?? ScrcpyPointerId.Finger,
    pointerX: message.pointerX,
    pointerY: message.pointerY,
    videoWidth: width,
    videoHeight: height,
    pressure: message.pressure ?? 1,
    actionButton:
      message.actionButton ?? AndroidMotionEventButton.Primary,
    buttons: message.buttons ?? AndroidMotionEventButton.Primary,
  };
}

export async function injectTouch(message) {
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }

  const { width, height } = activeSession.getVideoSize();
  // Soft-skip during reconnect (settings audio toggle) — size arrives with first frame.
  if (!width || !height) {
    return;
  }

  await activeSession.client.controller.injectTouch(
    resolveTouchPayload(message, width, height),
  );
}

/** Same-tick Up/Down/Move (or any sequence) without IPC gaps between actions. */
export async function injectTouchBatch(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return;
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }

  const { width, height } = activeSession.getVideoSize();
  if (!width || !height) {
    return;
  }

  const controller = activeSession.client.controller;
  for (const message of messages) {
    await controller.injectTouch(resolveTouchPayload(message, width, height));
  }
}

export async function injectScroll(message) {
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }

  const { width, height } = activeSession.getVideoSize();
  if (!width || !height) {
    return;
  }

  await activeSession.client.controller.injectScroll({
    pointerX: message.pointerX,
    pointerY: message.pointerY,
    videoWidth: width,
    videoHeight: height,
    scrollX: message.scrollX ?? 0,
    scrollY: message.scrollY ?? 0,
    buttons: message.buttons ?? 0,
  });
}

export async function injectTap(pointerX, pointerY) {
  const down = {
    action: AndroidMotionEventAction.Down,
    pointerX,
    pointerY,
    pressure: 1,
    actionButton: AndroidMotionEventButton.Primary,
    buttons: AndroidMotionEventButton.Primary,
  };

  const up = {
    action: AndroidMotionEventAction.Up,
    pointerX,
    pointerY,
    pressure: 0,
    actionButton: AndroidMotionEventButton.Primary,
    buttons: 0,
  };

  await injectTouch(down);
  await injectTouch(up);
}

function needsClipboardPaste(text) {
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f) {
      return true;
    }
  }
  return false;
}

export async function injectText(text) {
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }
  if (!text) return;

  const controller = activeSession.client.controller;

  // scrcpy inject_text only supports ASCII; Cyrillic and other Unicode
  // must go through device clipboard + paste (Android 16 / modern IME).
  if (needsClipboardPaste(text)) {
    await controller.setClipboard({
      sequence: 0n,
      paste: true,
      content: text,
    });
    return;
  }

  await controller.injectText(text);
}

export async function injectKeyCode(message) {
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }

  await activeSession.client.controller.injectKeyCode({
    action: message.action,
    keyCode: message.keyCode,
    repeat: message.repeat ?? 0,
    metaState: message.metaState ?? AndroidKeyEventMeta.None,
  });
}

/**
 * Turn device display panel Off/Normal without stopping the stream.
 * Off reduces heat/battery while framebuffer still mirrors to PC.
 */
export async function setScreenPower(off) {
  if (!activeSession?.client.controller) {
    throw new Error("No active scrcpy control channel");
  }
  const mode = off
    ? AndroidScreenPowerMode.Off
    : AndroidScreenPowerMode.Normal;
  await activeSession.client.controller.setScreenPowerMode(mode);
  activeSession.screenPowerOff = !!off;
  return { screenPowerOff: activeSession.screenPowerOff };
}

export function getScreenPowerOff() {
  return !!activeSession?.screenPowerOff;
}

export { AndroidMotionEventAction, AndroidMotionEventButton, ScrcpyPointerId };
