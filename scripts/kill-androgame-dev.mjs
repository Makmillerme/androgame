/**
 * Kill only AndroGame nextron / next / electron child processes.
 * Does NOT kill Cursor MCP, tsserver, or Serena LSP.
 *
 * Usage: node scripts/kill-androgame-dev.mjs
 */
import { execFileSync } from "node:child_process";

/** Process is ours only if cmdline matches a runner and not an IDE helper. */
const INCLUDE = [
  "nextron\\bin\\nextron",
  "nextron/bin/nextron",
  "scripts\\dev.mjs",
  "scripts/dev.mjs",
  "electron\\cli.js",
  "electron/cli.js",
  "electron\\dist\\electron.exe",
  "electron/dist/electron.exe",
  "next\\dist\\bin\\next",
  "next/dist/bin/next",
  "next\\dist\\server\\lib\\start-server",
  "next/dist/server/lib/start-server",
  "renderer\\.next\\dev",
  "renderer/.next/dev",
];

const EXCLUDE = [
  "tsserver",
  "typescript-language-server",
  "typingsinstaller",
  "cursor\\resources",
  "cursor/resources",
  "mcp-server",
  "@modelcontextprotocol",
  "next-devtools-mcp",
  "shadcn\\dist",
  "@delorenj",
];

function listProcesses() {
  const ps = `
    Get-CimInstance Win32_Process |
      Where-Object { $_.Name -match '^(node|electron)(\\.exe)?$' } |
      Select-Object ProcessId, Name, CommandLine |
      ConvertTo-Json -Compress
  `;
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-Command", ps],
    { encoding: "utf8" },
  ).trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function matchesAndrogameDev(commandLine) {
  if (!commandLine) return false;
  const lower = String(commandLine).toLowerCase();
  if (EXCLUDE.some((marker) => lower.includes(marker.toLowerCase()))) {
    return false;
  }
  const inProject =
    lower.includes("androgame\\androgame") ||
    lower.includes("androgame/androgame");
  if (!inProject && !lower.includes("electron\\dist\\electron.exe")) {
    return false;
  }
  return INCLUDE.some((marker) => lower.includes(marker.toLowerCase()));
}

/** Also kill PIDs still listening on common renderer ports for this project. */
function killListenersOnPorts(ports) {
  for (const port of ports) {
    try {
      const raw = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`,
        ],
        { encoding: "utf8" },
      ).trim();
      if (!raw) continue;
      const pids = raw
        .split(/\r?\n/)
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isFinite(pid) && pid > 0);
      for (const pid of pids) {
        const procs = listProcesses().filter((p) => p.ProcessId === pid);
        const cmdline = String(procs[0]?.CommandLine ?? "").toLowerCase();
        // Only reclaim if the listener belongs to this repo (avoid killing unrelated 8888 apps).
        if (
          !cmdline.includes("androgame\\androgame") &&
          !cmdline.includes("androgame/androgame")
        ) {
          continue;
        }
        try {
          execFileSync("taskkill", ["/F", "/PID", String(pid)], {
            stdio: "ignore",
          });
          console.log(`[androgame:kill] freed port ${port} (PID ${pid})`);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }
}

function main() {
  const processes = listProcesses();
  const targets = processes.filter((p) => matchesAndrogameDev(p.CommandLine));

  if (targets.length === 0) {
    console.log("[androgame:kill] no androgame nextron/electron processes found");
  } else {
    for (const proc of targets) {
      try {
        process.kill(proc.ProcessId, "SIGTERM");
        console.log(
          `[androgame:kill] terminated PID ${proc.ProcessId} (${proc.Name})`,
        );
      } catch {
        try {
          execFileSync("taskkill", ["/F", "/PID", String(proc.ProcessId)], {
            stdio: "ignore",
          });
          console.log(
            `[androgame:kill] force-killed PID ${proc.ProcessId} (${proc.Name})`,
          );
        } catch (killError) {
          console.warn(
            `[androgame:kill] failed PID ${proc.ProcessId}:`,
            killError instanceof Error ? killError.message : killError,
          );
        }
      }
    }
  }

  // Orphan next start-server often keeps 8888 after Ctrl+C.
  killListenersOnPorts([8888]);
}

main();
