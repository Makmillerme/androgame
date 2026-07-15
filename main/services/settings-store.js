import Store from "electron-store";

const DEFAULT_SETTINGS = {
  maxSize: 0,
  maxFps: 60,
  videoBitRate: 8_000_000,
  videoCodec: "h264",
  /** Phone → PC audio (Opus). Off by default to keep low-latency video path. */
  audioEnabled: false,
  /** Invert mouse wheel scroll (renderer-side, no scrcpy restart). */
  wheelInvertY: false,
};

const store = new Store({
  name: "stream-settings",
  defaults: DEFAULT_SETTINGS,
});

export function getSettings() {
  return {
    maxSize: store.get("maxSize", DEFAULT_SETTINGS.maxSize),
    maxFps: store.get("maxFps", DEFAULT_SETTINGS.maxFps),
    videoBitRate: store.get("videoBitRate", DEFAULT_SETTINGS.videoBitRate),
    videoCodec: store.get("videoCodec", DEFAULT_SETTINGS.videoCodec),
    audioEnabled: !!store.get("audioEnabled", DEFAULT_SETTINGS.audioEnabled),
    wheelInvertY: !!store.get("wheelInvertY", DEFAULT_SETTINGS.wheelInvertY),
  };
}

/** True when values would change the running scrcpy encode session. */
export function settingsNeedRestart(before, after) {
  return (
    before.maxSize !== after.maxSize ||
    before.maxFps !== after.maxFps ||
    before.videoBitRate !== after.videoBitRate ||
    before.videoCodec !== after.videoCodec ||
    before.audioEnabled !== after.audioEnabled
  );
}

export function updateSettings(partial) {
  if (partial.maxSize !== undefined) store.set("maxSize", partial.maxSize);
  if (partial.maxFps !== undefined) store.set("maxFps", partial.maxFps);
  if (partial.videoBitRate !== undefined) {
    store.set("videoBitRate", partial.videoBitRate);
  }
  if (partial.videoCodec !== undefined) {
    store.set("videoCodec", partial.videoCodec);
  }
  if (partial.audioEnabled !== undefined) {
    store.set("audioEnabled", !!partial.audioEnabled);
  }
  if (partial.wheelInvertY !== undefined) {
    store.set("wheelInvertY", !!partial.wheelInvertY);
  }
  return getSettings();
}
