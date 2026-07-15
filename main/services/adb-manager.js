import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { app } from "electron";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let adbPath = "adb";
let serverClient = null;
let trackDispose = null;

function resolveAdbPath() {
  const candidates = [
    path.join(app.getAppPath(), "resources", "platform-tools", "adb.exe"),
    path.join(process.cwd(), "resources", "platform-tools", "adb.exe"),
    path.join(__dirname, "..", "..", "resources", "platform-tools", "adb.exe"),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return "adb";
}

function resolveAdbServerSpec() {
  // ADB_SERVER_SOCKET, e.g. "tcp:localhost:5037"
  const raw = process.env.ADB_SERVER_SOCKET;
  if (raw) {
    const match = /^tcp:([^:]+):(\d+)$/.exec(raw);
    if (match) {
      return { host: match[1], port: Number.parseInt(match[2], 10) };
    }
  }

  const host = process.env.ANDROID_ADB_SERVER_ADDRESS || "127.0.0.1";
  const port = process.env.ANDROID_ADB_SERVER_PORT
    ? Number.parseInt(process.env.ANDROID_ADB_SERVER_PORT, 10)
    : 5037;

  return { host, port };
}

export async function ensureAdbServer() {
  adbPath = resolveAdbPath();

  try {
    await new Promise((resolve, reject) => {
      const proc = spawn(adbPath, ["start-server"], { stdio: "ignore" });
      proc.on("error", reject);
      proc.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`adb start-server exited with code ${code}`));
      });
    });
  } catch (error) {
    console.warn(
      `[androgame] Could not spawn "${adbPath} start-server" (${error.message}). ` +
        "Assuming an ADB server is already running, or make sure adb is installed and in PATH.",
    );
  }

  const spec = resolveAdbServerSpec();
  const connector = new AdbServerNodeTcpConnector(spec);
  serverClient = new AdbServerClient(connector);

  try {
    await serverClient.getVersion();
  } catch (error) {
    throw new Error(
      `Could not reach ADB server at ${spec.host}:${spec.port}. ` +
        `Install Android platform-tools (or place adb.exe in resources/platform-tools/) ` +
        `and ensure "adb start-server" succeeds. Original error: ${error.message}`,
    );
  }
}

export function getServerClient() {
  if (!serverClient) {
    throw new Error("ADB server not initialized");
  }
  return serverClient;
}

export async function listDevices() {
  const client = getServerClient();
  const devices = await client.getDevices([
    "unauthorized",
    "offline",
    "device",
  ]);

  return devices.map((device) => ({
    serial: device.serial,
    state: device.state,
    product: device.product ?? null,
    model: device.model ?? null,
    device: device.device ?? null,
    transportId: device.transportId.toString(),
  }));
}

export async function createAdbForDevice(serial) {
  const client = getServerClient();
  return client.createAdb({ serial });
}

export async function startDeviceTracking(onChange) {
  const client = getServerClient();
  const observer = await client.trackDevices();

  const handler = () => {
    void listDevices().then(onChange).catch(console.error);
  };

  observer.onListChange(handler);
  trackDispose = () => observer.stop();

  handler();
}

export function stopDeviceTracking() {
  trackDispose?.();
  trackDispose = null;
}

export function getAdbExecutablePath() {
  return adbPath;
}
