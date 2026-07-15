import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { app, ipcMain } from "electron";
import serve from "electron-serve";
import { createWindow } from "./helpers/create-window.js";
import {
  ensureAdbServer,
  listDevices,
  createAdbForDevice,
  startDeviceTracking,
  stopDeviceTracking,
} from "./services/adb-manager.js";
import {
  startSession,
  stopSession,
  restartSession,
  getActiveSession,
  getConnectedSerial,
  injectTouch,
  injectTouchBatch,
  injectTap,
  injectScroll,
  injectText,
  injectKeyCode,
  setScreenPower,
  getScreenPowerOff,
} from "./services/scrcpy-session.js";
import {
  getSettings,
  updateSettings,
  settingsNeedRestart,
} from "./services/settings-store.js";
import { getUsbPortInfo } from "./services/usb-info.js";
import {
  installMainDiagnostics,
  logError,
  logInfo,
} from "./services/logger.js";

installMainDiagnostics(app, ipcMain);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isProd = process.env.NODE_ENV === "production";

// Streaming profile — must run before app.ready.
// Prefer discrete GPU; avoid Chromium throttling when window is unfocused.
// Do NOT disable-frame-rate-limit: uncapped compositor can thrash GPU and drop stream FPS.
app.commandLine.appendSwitch("force_high_performance_gpu");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");

function getPreloadPath() {
  const bundled = path.join(__dirname, "preload.js");
  if (existsSync(bundled)) {
    return bundled;
  }
  return path.join(process.cwd(), "main", "preload.ts");
}

if (isProd) {
  serve({ directory: "app" });
} else {
  app.setPath("userData", `${app.getPath("userData")} (development)`);
}

let mainWindow = null;
let connectedSerial = null;
let videoPumpAbort = null;
let videoPumpStream = null;
let videoPumpPromise = null;
let videoLastConfiguration = null;

/** Phase B: batch video IPC to cut invoke overhead (Electron cannot transfer ArrayBuffer). */
const VIDEO_BATCH_MAX_PACKETS = 6;
const VIDEO_BATCH_MAX_BYTES = 384 * 1024;
const VIDEO_BATCH_FLUSH_MS = 2;
const VIDEO_MAX_PENDING_BATCHES = 8;

let videoBatch = [];
let videoBatchBytes = 0;
let videoBatchTimer = null;
let videoPendingBatches = 0;
/** @type {Array<() => void>} */
let videoAckWaiters = [];

function sendVideoMetadata(videoStreamInfo) {
  const metadata = videoStreamInfo.metadata;
  mainWindow?.webContents.send("androgame:video-metadata", {
    codec: metadata.codec,
    deviceName: metadata.deviceName,
    width: videoStreamInfo.width,
    height: videoStreamInfo.height,
  });
}

function notifyVideoAckWaiters() {
  const waiters = videoAckWaiters;
  videoAckWaiters = [];
  for (const resolve of waiters) resolve();
}

function onVideoBatchAck() {
  videoPendingBatches = Math.max(0, videoPendingBatches - 1);
  notifyVideoAckWaiters();
}

function clearVideoBatchState() {
  if (videoBatchTimer) {
    clearTimeout(videoBatchTimer);
    videoBatchTimer = null;
  }
  videoBatch = [];
  videoBatchBytes = 0;
  videoPendingBatches = 0;
  notifyVideoAckWaiters();
}

function flushVideoBatch() {
  if (videoBatchTimer) {
    clearTimeout(videoBatchTimer);
    videoBatchTimer = null;
  }
  if (videoBatch.length === 0) return;

  const packets = videoBatch;
  videoBatch = [];
  videoBatchBytes = 0;

  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }

  videoPendingBatches += 1;
  mainWindow.webContents.send("androgame:video-packet-batch", { packets });
}

function enqueueVideoPacket(message) {
  const bytes =
    message.data instanceof Uint8Array ? message.data.byteLength : 0;
  videoBatch.push(message);
  videoBatchBytes += bytes;

  const oversized =
    videoBatch.length >= VIDEO_BATCH_MAX_PACKETS ||
    videoBatchBytes >= VIDEO_BATCH_MAX_BYTES;
  if (oversized) {
    flushVideoBatch();
    return;
  }
  if (!videoBatchTimer) {
    videoBatchTimer = setTimeout(() => {
      videoBatchTimer = null;
      flushVideoBatch();
    }, VIDEO_BATCH_FLUSH_MS);
  }
}

function waitForVideoCredit(abort) {
  if (videoPendingBatches < VIDEO_MAX_PENDING_BATCHES) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reclaimCredit) => {
      if (settled) return;
      settled = true;
      abort.signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (reclaimCredit) {
        // Lost/late ack must not leave us permanently congested.
        videoPendingBatches = Math.max(0, videoPendingBatches - 1);
      }
      resolve();
    };
    const onAbort = () => finish(false);
    abort.signal.addEventListener("abort", onAbort, { once: true });
    videoAckWaiters.push(() => finish(false));
    const timer = setTimeout(() => finish(true), 32);
  });
}

function replayCachedConfiguration() {
  if (!videoLastConfiguration) return;
  enqueueVideoPacket({
    packetType: "configuration",
    data: videoLastConfiguration,
  });
  flushVideoBatch();
}

async function pumpVideoToRenderer(videoStreamInfo) {
  sendVideoMetadata(videoStreamInfo);

  if (videoPumpStream === videoStreamInfo && videoPumpPromise) {
    replayCachedConfiguration();
    return;
  }

  await stopVideoPump();
  const abort = new AbortController();
  videoPumpAbort = abort;
  videoPumpStream = videoStreamInfo;

  videoPumpPromise = (async () => {
    const reader = videoStreamInfo.stream.getReader();
    const cancelOnAbort = () => {
      reader.cancel().catch(() => {});
    };
    abort.signal.addEventListener("abort", cancelOnAbort);

    try {
      while (true) {
        await waitForVideoCredit(abort);
        if (abort.signal.aborted) break;

        const { done, value: packet } = await reader.read();
        if (done || abort.signal.aborted) break;

        const raw = packet.data;
        const packetData =
          raw instanceof Uint8Array ? raw : new Uint8Array(raw);

        // No P-frame drop under normal load — backpressure waits on credit.
        // Dropping non-keyframes at native+90 tanks decoder FPS / HUD drops.

        if (packet.type === "configuration") {
          videoLastConfiguration = packetData.slice();
        }

        enqueueVideoPacket({
          packetType: packet.type,
          keyframe: packet.keyframe,
          pts: packet.pts?.toString(),
          data: packetData,
          capturedAt: Date.now(),
        });
      }

      flushVideoBatch();

      if (!abort.signal.aborted) {
        mainWindow?.webContents.send("androgame:video-end");
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        logError("video.pump", error);
        mainWindow?.webContents.send(
          "androgame:video-error",
          error instanceof Error ? error.message : String(error),
        );
      }
    } finally {
      abort.signal.removeEventListener("abort", cancelOnAbort);
      clearVideoBatchState();
      if (videoPumpStream === videoStreamInfo) {
        videoPumpStream = null;
        videoPumpPromise = null;
      }
    }
  })();
}

async function stopVideoPump() {
  const abort = videoPumpAbort;
  const promise = videoPumpPromise;
  videoPumpAbort = null;
  videoPumpStream = null;
  videoPumpPromise = null;
  videoLastConfiguration = null;
  clearVideoBatchState();
  abort?.abort();
  if (promise) {
    await promise.catch(() => {});
  }
}

/** Audio IPC — small packets; simple batch, no credit backpressure. */
const AUDIO_BATCH_MAX_PACKETS = 12;
const AUDIO_BATCH_FLUSH_MS = 8;

let audioPumpAbort = null;
let audioPumpPromise = null;
/** Serialize pump starts — Strict Mode / settings restart can call subscribe-audio twice. */
let audioPumpGate: Promise<unknown> = Promise.resolve();
let audioBatch = [];
let audioBatchTimer = null;

function clearAudioBatchState() {
  if (audioBatchTimer) {
    clearTimeout(audioBatchTimer);
    audioBatchTimer = null;
  }
  audioBatch = [];
}

function flushAudioBatch() {
  if (audioBatchTimer) {
    clearTimeout(audioBatchTimer);
    audioBatchTimer = null;
  }
  if (audioBatch.length === 0) return;
  const packets = audioBatch;
  audioBatch = [];
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("androgame:audio-packet-batch", { packets });
}

function enqueueAudioPacket(message) {
  audioBatch.push(message);
  if (audioBatch.length >= AUDIO_BATCH_MAX_PACKETS) {
    flushAudioBatch();
    return;
  }
  if (!audioBatchTimer) {
    audioBatchTimer = setTimeout(() => {
      audioBatchTimer = null;
      flushAudioBatch();
    }, AUDIO_BATCH_FLUSH_MS);
  }
}

async function stopAudioPump() {
  const abort = audioPumpAbort;
  const promise = audioPumpPromise;
  audioPumpAbort = null;
  audioPumpPromise = null;
  clearAudioBatchState();
  abort?.abort();
  if (promise) {
    await promise.catch(() => {});
  }
}

/**
 * Subscribe to scrcpy audioStream when settings.audioEnabled.
 * Soft-fail: disabled/errored → status event, video continues.
 * Concurrent calls are serialized via audioPumpGate (avoids ReadableStream locked).
 */
async function pumpAudioToRenderer() {
  const run = async () => {
    await stopAudioPump();

    const settings = getSettings();
    if (!settings.audioEnabled) {
      const status = { state: "idle" as const };
      mainWindow?.webContents.send("androgame:audio-status", status);
      mainWindow?.webContents.send("androgame:audio-end");
      return status;
    }

    const session = getActiveSession();
    if (!session?.client?.audioStream) {
      const status = { state: "disabled" as const };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    let metadata;
    try {
      metadata = await session.client.audioStream;
    } catch (error) {
      logError("audio.metadata", error);
      const status = {
        state: "errored" as const,
        message: error instanceof Error ? error.message : String(error),
      };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    if (!metadata || metadata.type === "disabled") {
      const status = { state: "disabled" as const };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }
    if (metadata.type === "errored") {
      const status = {
        state: "errored" as const,
        message: "Audio stream init failed",
      };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    if (!metadata.stream || typeof metadata.stream.getReader !== "function") {
      const status = {
        state: "errored" as const,
        message: "Audio stream missing",
      };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    // Stream already locked (previous pump not fully released / double subscribe).
    if (metadata.stream.locked) {
      const status = {
        state: "errored" as const,
        message: "Audio stream busy — retry subscribe after reconnect",
      };
      logError(
        "audio.stream-locked",
        new Error(status.message),
      );
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    let reader;
    try {
      reader = metadata.stream.getReader();
    } catch (error) {
      logError("audio.getReader", error);
      const status = {
        state: "errored" as const,
        message:
          error instanceof Error ? error.message : "Audio getReader failed",
      };
      mainWindow?.webContents.send("androgame:audio-status", status);
      return status;
    }

    const codecName =
      metadata.codec?.optionValue ?? metadata.codec?.webCodecId ?? "opus";
    const status = { state: "playing" as const, codec: codecName };
    mainWindow?.webContents.send("androgame:audio-status", status);

    const abort = new AbortController();
    audioPumpAbort = abort;

    audioPumpPromise = (async () => {
      const cancelOnAbort = () => {
        reader.cancel().catch(() => {});
      };
      abort.signal.addEventListener("abort", cancelOnAbort);

      try {
        while (true) {
          if (abort.signal.aborted) break;
          const { done, value: packet } = await reader.read();
          if (done || abort.signal.aborted) break;

          const raw = packet.data;
          if (!raw) continue;
          const packetData =
            raw instanceof Uint8Array ? raw : new Uint8Array(raw);

          enqueueAudioPacket({
            packetType: packet.type,
            pts: packet.pts?.toString(),
            data: packetData,
          });
        }

        flushAudioBatch();
        if (!abort.signal.aborted) {
          mainWindow?.webContents.send("androgame:audio-end");
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          logError("audio.pump", error);
          mainWindow?.webContents.send("androgame:audio-status", {
            state: "errored",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        abort.signal.removeEventListener("abort", cancelOnAbort);
        try {
          reader.releaseLock();
        } catch {
          // Already released by cancel.
        }
        clearAudioBatchState();
        if (audioPumpAbort === abort) {
          audioPumpAbort = null;
          audioPumpPromise = null;
        }
      }
    })();

    // Do not await the pump loop — it runs until stop/abort.
    void audioPumpPromise;
    return status;
  };

  const queued = audioPumpGate.then(run, run);
  audioPumpGate = queued.then(
    () => undefined,
    () => undefined,
  );
  return queued;
}

function broadcastDevices() {
  void listDevices()
    .then((devices) => {
      mainWindow?.webContents.send("androgame:devices-changed", devices);
    })
    .catch((error) => {
      logError("devices.broadcast", error);
    });
}

;(async () => {
  await app.whenReady();
  logInfo("app", "ready", {
    isProd,
    argv: process.argv.slice(1),
  });

  try {
    await ensureAdbServer();
    logInfo("adb", "server ready");
  } catch (error) {
    logError("adb.init", error);
  }

  mainWindow = createWindow("main", {
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0a0a0a",
    webPreferences: {
      preload: getPreloadPath(),
      contextIsolation: true,
      sandbox: false,
    },
  });

  mainWindow.on("enter-full-screen", () => {
    mainWindow?.webContents.send("androgame:window-fullscreen-changed", true);
  });
  mainWindow.on("leave-full-screen", () => {
    mainWindow?.webContents.send("androgame:window-fullscreen-changed", false);
  });

  if (isProd) {
    await mainWindow.loadURL("app://./");
  } else {
    const port = process.argv[2];
    mainWindow.webContents.on("render-process-gone", (_event, details) => {
      logError("window.render-process-gone", new Error(details.reason), details);
    });
    mainWindow.webContents.on("unresponsive", () => {
      logError("window.unresponsive", new Error("BrowserWindow became unresponsive"));
    });
    // Electron 41+: use Event<WebContentsConsoleMessageEventParams> only (no legacy args).
    mainWindow.webContents.on("console-message", (event) => {
      const {
        level,
        message,
        lineNumber,
        sourceId,
      } = event as unknown as {
        level: "info" | "warning" | "error" | "debug";
        message: string;
        lineNumber: number;
        sourceId: string;
      };

      if (level !== "warning" && level !== "error") return;
      // Next.js / Turbopack need eval in dev; Electron warns until packaged.
      if (message.includes("Electron Security Warning")) return;
      if (message.includes("Insecure Content-Security-Policy")) return;

      logInfo("renderer.console", message, { level, line: lineNumber, sourceId });
    });
    await mainWindow.loadURL(`http://localhost:${port}/`);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  }

  await startDeviceTracking(broadcastDevices);
})();

app.on("window-all-closed", () => {
  stopDeviceTracking();
  void stopVideoPump();
  void stopAudioPump();
  void stopSession();
  app.quit();
});

ipcMain.on("androgame:video-batch-ack", () => {
  onVideoBatchAck();
});

ipcMain.handle("androgame:devices:list", async () => listDevices());

function buildSessionInfo(serial: string) {
  const session = getActiveSession();
  if (!session) {
    throw new Error("No active session");
  }

  return {
    serial,
    deviceName: session.videoStreamInfo?.metadata.deviceName ?? serial,
    width: session.getVideoSize().width,
    height: session.getVideoSize().height,
  };
}

ipcMain.handle("androgame:session:connect", async (_event, serial) => {
  if (!serial) {
    throw new Error("Device serial is required");
  }

  const existing = getActiveSession();
  if (existing && getConnectedSerial() === serial) {
    connectedSerial = serial;
    existing.onSizeChanged = (width, height) => {
      mainWindow?.webContents.send("androgame:video-size", { width, height });
    };
    return buildSessionInfo(serial);
  }

  await stopVideoPump();

  const adb = await createAdbForDevice(serial);
  const session = await startSession(adb, serial);
  connectedSerial = serial;

  session.onSizeChanged = (width, height) => {
    mainWindow?.webContents.send("androgame:video-size", { width, height });
  };

  return buildSessionInfo(serial);
});

ipcMain.handle("androgame:session:subscribe-video", async () => {
  const session = getActiveSession();
  if (!session?.videoStreamInfo) {
    throw new Error("No active video stream");
  }

  await pumpVideoToRenderer(session.videoStreamInfo);
});

ipcMain.handle("androgame:session:subscribe-audio", async () => {
  return pumpAudioToRenderer();
});

ipcMain.handle("androgame:session:disconnect", async () => {
  await stopVideoPump();
  await stopAudioPump();
  connectedSerial = null;
  await stopSession();
});

ipcMain.handle("androgame:session:status", async () => {
  const session = getActiveSession();
  if (!session) {
    return { connected: false };
  }

  const size = session.getVideoSize();
  return {
    connected: true,
    serial: connectedSerial,
    deviceName: session.videoStreamInfo?.metadata.deviceName ?? connectedSerial,
    width: size.width,
    height: size.height,
  };
});

ipcMain.handle("androgame:control:inject-touch", async (_event, message) => {
  await injectTouch(message);
});

// Aim path: one-way — no renderer roundtrip stall between Moves / edge resets.
ipcMain.on("androgame:control:inject-touch-fire", (_event, message) => {
  void injectTouch(message).catch((error) => {
    logError("control.inject-touch-fire", error);
  });
});

ipcMain.on("androgame:control:inject-touch-batch", (_event, messages) => {
  void injectTouchBatch(messages).catch((error) => {
    logError("control.inject-touch-batch", error);
  });
});

ipcMain.handle("androgame:control:inject-tap", async (_event, x, y) => {
  await injectTap(x, y);
});

ipcMain.handle("androgame:control:inject-scroll", async (_event, message) => {
  await injectScroll(message);
});

ipcMain.handle("androgame:control:inject-text", async (_event, text) => {
  await injectText(text);
});

ipcMain.handle("androgame:control:inject-key-code", async (_event, message) => {
  await injectKeyCode(message);
});

ipcMain.handle("androgame:control:set-screen-power", async (_event, off) => {
  return setScreenPower(!!off);
});

ipcMain.handle("androgame:control:get-screen-power-off", async () => {
  return getScreenPowerOff();
});

ipcMain.handle("androgame:settings:get", async () => getSettings());

ipcMain.handle("androgame:settings:update", async (_event, partial) => {
  const before = getSettings();
  const after = updateSettings(partial);
  const restarted = settingsNeedRestart(before, after);

  const serial = getConnectedSerial();
  if (!serial) {
    return { session: null, restarted: false };
  }

  // Encode params cannot hot-apply in scrcpy — but skip full restart when unchanged.
  if (!restarted) {
    return { session: buildSessionInfo(serial), restarted: false };
  }

  await stopVideoPump();
  await stopAudioPump();
  mainWindow?.webContents.send("androgame:video-end");
  mainWindow?.webContents.send("androgame:audio-end");

  const adb = await createAdbForDevice(serial);
  const session = await restartSession(adb, serial);
  connectedSerial = serial;

  session.onSizeChanged = (width, height) => {
    mainWindow?.webContents.send("androgame:video-size", { width, height });
  };

  if (session.videoStreamInfo) {
    await pumpVideoToRenderer(session.videoStreamInfo);
  }
  await pumpAudioToRenderer();

  return { session: buildSessionInfo(serial), restarted: true };
});

ipcMain.handle(
  "androgame:usb:info",
  async (_event, serial: string, forceRefresh = false) =>
    getUsbPortInfo(serial, forceRefresh),
);

ipcMain.handle("androgame:window:set-fullscreen", async (_event, value) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setFullScreen(!!value);
});

ipcMain.handle("androgame:window:get-fullscreen", async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return mainWindow.isFullScreen();
});
