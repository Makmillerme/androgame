import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  AudioPacketBatchMessage,
  AudioStreamStatus,
  DeviceInfo,
  KeyInjectMessage,
  ScreenPowerResult,
  SessionInfo,
  SettingsUpdateResult,
  StreamSettings,
  ScrollInjectMessage,
  TouchInjectMessage,
  UsbPortInfo,
  VideoMetadata,
  VideoPacketBatchMessage,
  VideoPacketMessage,
  VideoSize,
} from "../shared/androgame";

contextBridge.exposeInMainWorld("androgame", {
  devices: {
    list: (): Promise<DeviceInfo[]> =>
      ipcRenderer.invoke("androgame:devices:list"),
    onChanged: (callback: (devices: DeviceInfo[]) => void) => {
      const handler = (_event: IpcRendererEvent, devices: DeviceInfo[]) =>
        callback(devices);
      ipcRenderer.on("androgame:devices-changed", handler);
      return () =>
        ipcRenderer.removeListener("androgame:devices-changed", handler);
    },
  },
  session: {
    connect: (serial: string): Promise<SessionInfo> =>
      ipcRenderer.invoke("androgame:session:connect", serial),
    disconnect: (): Promise<void> =>
      ipcRenderer.invoke("androgame:session:disconnect"),
    status: (): Promise<
      | { connected: false }
      | ({ connected: true } & VideoSize & { serial: string | null })
    > => ipcRenderer.invoke("androgame:session:status"),
    subscribeVideo: (): Promise<void> =>
      ipcRenderer.invoke("androgame:session:subscribe-video"),
    subscribeAudio: (): Promise<AudioStreamStatus> =>
      ipcRenderer.invoke("androgame:session:subscribe-audio"),
    onVideoSize: (callback: (size: VideoSize) => void) => {
      const handler = (_event: IpcRendererEvent, size: VideoSize) =>
        callback(size);
      ipcRenderer.on("androgame:video-size", handler);
      return () => ipcRenderer.removeListener("androgame:video-size", handler);
    },
    onVideoMetadata: (callback: (metadata: VideoMetadata) => void) => {
      const handler = (_event: IpcRendererEvent, metadata: VideoMetadata) =>
        callback(metadata);
      ipcRenderer.on("androgame:video-metadata", handler);
      return () =>
        ipcRenderer.removeListener("androgame:video-metadata", handler);
    },
    onVideoPacket: (callback: (packet: VideoPacketMessage) => void) => {
      const handler = (_event: IpcRendererEvent, packet: VideoPacketMessage) =>
        callback(packet);
      ipcRenderer.on("androgame:video-packet", handler);
      return () =>
        ipcRenderer.removeListener("androgame:video-packet", handler);
    },
    onVideoPacketBatch: (callback: (batch: VideoPacketBatchMessage) => void) => {
      const handler = (
        _event: IpcRendererEvent,
        batch: VideoPacketBatchMessage,
      ) => {
        callback(batch);
        // Credit main-process backpressure accounting.
        ipcRenderer.send("androgame:video-batch-ack");
      };
      ipcRenderer.on("androgame:video-packet-batch", handler);
      return () =>
        ipcRenderer.removeListener("androgame:video-packet-batch", handler);
    },
    onVideoEnd: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("androgame:video-end", handler);
      return () => ipcRenderer.removeListener("androgame:video-end", handler);
    },
    onVideoError: (callback: (message: string) => void) => {
      const handler = (_event: IpcRendererEvent, message: string) =>
        callback(message);
      ipcRenderer.on("androgame:video-error", handler);
      return () =>
        ipcRenderer.removeListener("androgame:video-error", handler);
    },
    onAudioPacketBatch: (
      callback: (batch: AudioPacketBatchMessage) => void,
    ) => {
      const handler = (
        _event: IpcRendererEvent,
        batch: AudioPacketBatchMessage,
      ) => callback(batch);
      ipcRenderer.on("androgame:audio-packet-batch", handler);
      return () =>
        ipcRenderer.removeListener("androgame:audio-packet-batch", handler);
    },
    onAudioStatus: (callback: (status: AudioStreamStatus) => void) => {
      const handler = (_event: IpcRendererEvent, status: AudioStreamStatus) =>
        callback(status);
      ipcRenderer.on("androgame:audio-status", handler);
      return () =>
        ipcRenderer.removeListener("androgame:audio-status", handler);
    },
    onAudioEnd: (callback: () => void) => {
      const handler = () => callback();
      ipcRenderer.on("androgame:audio-end", handler);
      return () => ipcRenderer.removeListener("androgame:audio-end", handler);
    },
  },
  control: {
    injectTouch: (message: TouchInjectMessage): Promise<void> =>
      ipcRenderer.invoke("androgame:control:inject-touch", message),
    injectTouchFire: (message: TouchInjectMessage): void => {
      ipcRenderer.send("androgame:control:inject-touch-fire", message);
    },
    injectTouchBatch: (messages: TouchInjectMessage[]): void => {
      ipcRenderer.send("androgame:control:inject-touch-batch", messages);
    },
    injectTap: (x: number, y: number): Promise<void> =>
      ipcRenderer.invoke("androgame:control:inject-tap", x, y),
    injectScroll: (message: ScrollInjectMessage): Promise<void> =>
      ipcRenderer.invoke("androgame:control:inject-scroll", message),
    injectText: (text: string): Promise<void> =>
      ipcRenderer.invoke("androgame:control:inject-text", text),
    injectKeyCode: (message: KeyInjectMessage): Promise<void> =>
      ipcRenderer.invoke("androgame:control:inject-key-code", message),
    setScreenPower: (off: boolean): Promise<ScreenPowerResult> =>
      ipcRenderer.invoke("androgame:control:set-screen-power", off),
    getScreenPowerOff: (): Promise<boolean> =>
      ipcRenderer.invoke("androgame:control:get-screen-power-off"),
  },
  settings: {
    get: (): Promise<StreamSettings> =>
      ipcRenderer.invoke("androgame:settings:get"),
    update: (
      partial: Partial<StreamSettings>,
    ): Promise<SettingsUpdateResult> =>
      ipcRenderer.invoke("androgame:settings:update", partial),
  },
  usb: {
    getInfo: (serial: string, forceRefresh = false): Promise<UsbPortInfo> =>
      ipcRenderer.invoke("androgame:usb:info", serial, forceRefresh),
  },
  window: {
    setFullscreen: (value: boolean): Promise<void> =>
      ipcRenderer.invoke("androgame:window:set-fullscreen", value),
    getFullscreen: (): Promise<boolean> =>
      ipcRenderer.invoke("androgame:window:get-fullscreen"),
    onFullscreenChanged: (callback: (value: boolean) => void) => {
      const handler = (_event: IpcRendererEvent, value: boolean) =>
        callback(value);
      ipcRenderer.on("androgame:window-fullscreen-changed", handler);
      return () =>
        ipcRenderer.removeListener(
          "androgame:window-fullscreen-changed",
          handler,
        );
    },
  },
});
