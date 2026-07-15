import { spawn } from "node:child_process";

const cache = new Map();

const PS_SCRIPT_BODY = `
$ErrorActionPreference = 'SilentlyContinue'
$device = Get-PnpDevice -PresentOnly | Where-Object { $_.InstanceId -match [regex]::Escape($Serial) } | Select-Object -First 1
if (-not $device) {
  @{ found = $false } | ConvertTo-Json -Compress
  exit 0
}
$instanceId = $device.InstanceId
$location = (Get-PnpDeviceProperty -InstanceId $instanceId -KeyName 'DEVPKEY_Device_LocationInfo').Data
$hubDepth = 0
$controllerName = ''
$controllerType = 'unknown'
$likelyUsbVersion = 'unknown'
$current = $instanceId
for ($i = 0; $i -lt 12; $i++) {
  $parentId = (Get-PnpDeviceProperty -InstanceId $current -KeyName 'DEVPKEY_Device_Parent').Data
  if (-not $parentId) { break }
  if ($parentId -match 'USB\\\\ROOT_HUB|USB\\\\ROOT_HUB30|USB\\\\ROOT_HUB20') {
    $hubDepth++
  }
  $parent = Get-PnpDevice -InstanceId $parentId -ErrorAction SilentlyContinue
  if ($parent) {
    $name = $parent.FriendlyName
    if ($name -match 'xHCI|USB 3\\.0|USB3') {
      $controllerName = $name
      $controllerType = 'xHCI'
      $likelyUsbVersion = 'USB 3.x capable'
      break
    }
    if ($name -match 'EHCI|USB 2\\.0 Enhanced') {
      $controllerName = $name
      $controllerType = 'EHCI'
      $likelyUsbVersion = 'USB 2.0'
      break
    }
    if ($name -match 'OHCI|USB 2\\.0|USB2') {
      $controllerName = $name
      $controllerType = 'OHCI'
      $likelyUsbVersion = 'USB 2.0'
      break
    }
  }
  $current = $parentId
}
@{
  found = $true
  locationInfo = [string]$location
  controllerName = [string]$controllerName
  controllerType = [string]$controllerType
  likelyUsbVersion = [string]$likelyUsbVersion
  hubDepth = [int]$hubDepth
} | ConvertTo-Json -Compress
`;

function escapePowerShellSingleQuoted(value) {
  return value.replace(/'/g, "''");
}

function buildPowerShellCommand(serial) {
  const safeSerial = escapePowerShellSingleQuoted(serial);
  return `$Serial = '${safeSerial}'\n${PS_SCRIPT_BODY}`;
}

function runPowerShell(serial) {
  return new Promise((resolve) => {
    const proc = spawn(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        buildPowerShellCommand(serial),
      ],
      { windowsHide: true },
    );

    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      proc.kill();
      resolve({ found: false, error: "USB detection timed out" });
    }, 5000);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        resolve({
          found: false,
          error: stderr.trim() || "PowerShell USB detection failed",
        });
        return;
      }

      try {
        const parsed = JSON.parse(stdout.trim());
        resolve(parsed);
      } catch {
        resolve({ found: false, error: "Failed to parse USB info" });
      }
    });

    proc.on("error", (error) => {
      clearTimeout(timer);
      resolve({ found: false, error: error.message });
    });
  });
}

export async function getUsbPortInfo(serial, forceRefresh = false) {
  if (!serial) {
    return { found: false, error: "Serial is required" };
  }

  if (!forceRefresh && cache.has(serial)) {
    return cache.get(serial);
  }

  const info = await runPowerShell(serial);
  cache.set(serial, info);
  return info;
}

export function clearUsbPortCache(serial) {
  if (serial) cache.delete(serial);
  else cache.clear();
}
