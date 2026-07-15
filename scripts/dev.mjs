import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const DEFAULT_RENDERER_PORT = 8888;

/**
 * Bind check must cover IPv4+IPv6 — Next listens on :::port (all interfaces).
 */
function canListen(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

async function isPortFree(port) {
  const v4 = await canListen(port, "0.0.0.0");
  if (!v4) return false;
  // Also probe IPv6 when available; failure to bind :: often means taken.
  const v6 = await canListen(port, "::").catch(() => true);
  return v6;
}

function getFreePort(host = "0.0.0.0") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

async function resolveRendererPort() {
  if (await isPortFree(DEFAULT_RENDERER_PORT)) {
    return DEFAULT_RENDERER_PORT;
  }
  const port = await getFreePort();
  console.warn(
    `[androgame:dev] port ${DEFAULT_RENDERER_PORT} busy — using free renderer port ${port}`,
  );
  return port;
}

function killStaleDevProcesses() {
  const killScript = path.join(__dirname, "kill-androgame-dev.mjs");
  const result = spawnSync(process.execPath, [killScript], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) {
    console.warn("[androgame:dev] kill script error:", result.error.message);
  }
}

async function main() {
  // Drop leftover nextron/next/electron so 8888 is free when possible.
  killStaleDevProcesses();
  await delay(400);

  const [rendererPort, remoteDebuggingPort, inspectPort] = await Promise.all([
    resolveRendererPort(),
    getFreePort(),
    getFreePort(),
  ]);

  // If 8888 still busy after kill (other app), we already picked another port.
  // Retry once after extra wait when we want the default.
  let port = rendererPort;
  if (port !== DEFAULT_RENDERER_PORT && (await isPortFree(DEFAULT_RENDERER_PORT))) {
    port = DEFAULT_RENDERER_PORT;
  }

  const electronOptions = [
    `--remote-debugging-port=${remoteDebuggingPort}`,
    `--inspect=${inspectPort}`,
  ].join(" ");

  console.log(
    `[androgame:dev] renderer=${port} remote-debugging=${remoteDebuggingPort} inspect=${inspectPort}`,
  );

  const nextronBin = path.join(root, "node_modules", "nextron", "bin", "nextron.cjs");
  const child = spawn(
    process.execPath,
    [
      nextronBin,
      `--renderer-port=${port}`,
      `--electron-options=${electronOptions}`,
      ...process.argv.slice(2),
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: process.env,
      shell: false,
    },
  );

  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));

  child.on("exit", (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

main().catch((error) => {
  console.error("[androgame:dev] failed to start", error);
  process.exit(1);
});
