import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const resourcesDir = join(root, "resources");
const target = join(resourcesDir, "scrcpy-server.jar");
const bundled = join(
  root,
  "node_modules",
  "@yume-chan",
  "fetch-scrcpy-server",
  "server.bin",
);

mkdirSync(resourcesDir, { recursive: true });

if (!existsSync(bundled)) {
  try {
    execSync("npx fetch-scrcpy-server 3.3", {
      cwd: root,
      stdio: "inherit",
    });
  } catch {
    console.warn("[androgame] Could not download scrcpy-server");
  }
}

if (existsSync(bundled)) {
  copyFileSync(bundled, target);
  console.log("[androgame] scrcpy-server.jar ready at resources/");
} else if (!existsSync(target)) {
  console.warn("[androgame] Missing scrcpy-server.jar");
}
