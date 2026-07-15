/**
 * Structured logging for Electron main process.
 * Prefer this over bare console.error so DevTools / terminal get stack + cause.
 */

function serializeUnknown(value, depth = 0) {
  if (value == null) return String(value);
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: value.cause ? serializeUnknown(value.cause, depth + 1) : undefined,
      code: "code" in value ? value.code : undefined,
      errno: "errno" in value ? value.errno : undefined,
      syscall: "syscall" in value ? value.syscall : undefined,
    };
  }
  if (depth >= 3) return String(value);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => serializeUnknown(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value).slice(0, 30)) {
      try {
        out[key] = serializeUnknown(entry, depth + 1);
      } catch {
        out[key] = "[unserializable]";
      }
    }
    return out;
  }
  return String(value);
}

export function formatError(error) {
  return serializeUnknown(error);
}

export function logError(scope, error, context) {
  const payload = {
    scope,
    at: new Date().toISOString(),
    error: formatError(error),
    context: context ? serializeUnknown(context) : undefined,
  };
  console.error(`[androgame:error] ${scope}`, JSON.stringify(payload, null, 2));
}

export function logWarn(scope, message, context) {
  if (context !== undefined) {
    console.warn(`[androgame:warn] ${scope}`, message, serializeUnknown(context));
    return;
  }
  console.warn(`[androgame:warn] ${scope}`, message);
}

export function logInfo(scope, message, context) {
  if (context !== undefined) {
    console.log(`[androgame:info] ${scope}`, message, serializeUnknown(context));
    return;
  }
  console.log(`[androgame:info] ${scope}`, message);
}

/**
 * Install process-level + ipcMain wrappers for detailed diagnostics.
 * @param {import('electron').App} app
 * @param {import('electron').IpcMain} ipcMain
 */
export function installMainDiagnostics(app, ipcMain) {
  process.on("uncaughtException", (error) => {
    logError("process.uncaughtException", error);
  });

  process.on("unhandledRejection", (reason) => {
    logError("process.unhandledRejection", reason);
  });

  app.on("render-process-gone", (_event, webContents, details) => {
    logError("app.render-process-gone", new Error(details.reason), {
      reason: details.reason,
      exitCode: details.exitCode,
      url: webContents.getURL?.(),
    });
  });

  app.on("child-process-gone", (_event, details) => {
    logError("app.child-process-gone", new Error(details.reason ?? "gone"), details);
  });

  const originalHandle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) =>
    originalHandle(channel, async (event, ...args) => {
      try {
        return await listener(event, ...args);
      } catch (error) {
        logError(`ipc.${channel}`, error, {
          argCount: args.length,
          argPreview: args.map((arg) => {
            if (arg == null) return arg;
            if (typeof arg === "string") return arg.slice(0, 120);
            if (typeof arg === "number" || typeof arg === "boolean") return arg;
            if (typeof arg === "object") {
              try {
                return JSON.stringify(arg).slice(0, 200);
              } catch {
                return Object.prototype.toString.call(arg);
              }
            }
            return typeof arg;
          }),
        });
        throw error;
      }
    });
}
