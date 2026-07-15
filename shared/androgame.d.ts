export type DeviceState = "device" | "unauthorized" | "offline";

export interface DeviceInfo {
  serial: string;
  state: DeviceState;
  product: string | null;
  model: string | null;
  device: string | null;
  transportId: string;
}

export interface SessionInfo {
  serial: string;
  deviceName: string;
  width: number;
  height: number;
}

export interface VideoSize {
  width: number;
  height: number;
}

export interface VideoMetadata {
  codec: number;
  deviceName?: string;
  width: number;
  height: number;
}

export interface VideoPacketMessage {
  packetType: "configuration" | "data";
  keyframe?: boolean;
  pts?: string;
  data: Uint8Array;
  capturedAt?: number;
}

export interface VideoPacketBatchMessage {
  packets: VideoPacketMessage[];
}

export interface StreamStats {
  fps: number;
  droppedFrames: number;
  bitrateMbps: number;
  /** IPC / soft-queue: Date.now at renderer minus main capturedAt. Not glass-to-glass. */
  pipelineLatencyMs: number;
  /** PTS inter-frame jitter proxy (ms). Not raw USB transport. */
  ptsJitterMs: number;
  /** Rough receive→present lag when frames advance (ms). */
  decodeMs: number;
  width: number;
  height: number;
  codec: number;
}

export type VideoCodecSetting = "h264" | "h265" | "av1";

export interface StreamSettings {
  maxSize: number;
  maxFps: number;
  videoBitRate: number;
  videoCodec: VideoCodecSetting;
  /** Forward phone audio (Opus) to PC. Requires scrcpy restart. */
  audioEnabled: boolean;
  /** Invert default mouse wheel scroll direction (native scrcpy scroll). */
  wheelInvertY: boolean;
}

export type ScreenPowerMode = "off" | "normal";

export interface ScreenPowerResult {
  screenPowerOff: boolean;
}

export interface AudioPacketMessage {
  packetType: "configuration" | "data";
  pts?: string;
  data: Uint8Array;
}

export interface AudioPacketBatchMessage {
  packets: AudioPacketMessage[];
}

export type AudioStreamStatus =
  | { state: "idle" }
  | { state: "playing"; codec: string }
  | { state: "disabled" }
  | { state: "errored"; message?: string };

export interface SettingsUpdateResult {
  session: SessionInfo | null;
  /** False when encode settings were unchanged — no scrcpy restart. */
  restarted: boolean;
}

export interface UsbPortInfo {
  found: boolean;
  locationInfo?: string;
  controllerName?: string;
  controllerType?: "xHCI" | "EHCI" | "OHCI" | "unknown";
  likelyUsbVersion?: string;
  hubDepth?: number;
  error?: string;
}

export interface TouchInjectMessage {
  action: number;
  pointerId?: bigint | number;
  pointerX: number;
  pointerY: number;
  pressure?: number;
  actionButton?: number;
  buttons?: number;
}

/** scrcpy INJECT_SCROLL — scrollX/scrollY in SDL units (~±16), normalized on wire. */
export interface ScrollInjectMessage {
  pointerX: number;
  pointerY: number;
  scrollX?: number;
  scrollY?: number;
  buttons?: number;
}

export interface KeyInjectMessage {
  action: number;
  keyCode: number;
  repeat?: number;
  metaState?: number;
}

export type KeymapBindingType =
  | "tap"
  | "hold"
  | "joystick"
  | "aim"
  | "wheel"
  | "program"
  | "aux";

export interface KeymapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TapBinding {
  id: string;
  type: "tap" | "hold";
  label: string;
  /** Keyboard `event.code` or mouse token `Mouse0`..`Mouse4` (MouseEvent.button). */
  key: string;
  x: number;
  y: number;
  /** Normalized touch/marker radius (0..1 of min video dimension). */
  radius: number;
}

/**
 * Dependent / auxiliary control: own key + screen point, active only while one
 * of `parentBindingIds` was the last selected weapon/context (e.g. fire-mode
 * for weapons 1–2). Same key may be shared across parents via one aux with
 * multiple parents, or several aux with the same key (armed one wins).
 */
export interface AuxBinding {
  id: string;
  type: "aux";
  label: string;
  /** Keyboard event.code or MouseN — the helper key (may match another aux). */
  key: string;
  /** tap = short press; hold = press-and-hold until key up. */
  action: "tap" | "hold";
  x: number;
  y: number;
  radius: number;
  /** Tap/hold binding ids that arm this aux (e.g. weapon 1 + weapon 2). */
  parentBindingIds: string[];
}

/** How the optional joystick extend key behaves. */
export type JoystickExtendMode = "hold" | "tap" | "combined";

export interface JoystickExtend {
  enabled: boolean;
  /** Keyboard event.code (e.g. ShiftLeft). */
  key: string;
  /**
   * hold — snap while key held;
   * tap — short press toggles sticky snap;
   * combined — hold OR sticky (short press toggles latch).
   */
  mode: JoystickExtendMode;
  /**
   * Marker used as sprint distance from joystick center (and as fixed snap
   * point when followDirection is false).
   */
  targetX: number;
  targetY: number;
  /**
   * true (default): sprint offset follows WASD (W+A / W+D diagonal sprint).
   * false: always snap to the fixed orange target (legacy forward-only).
   */
  followDirection?: boolean;
  /**
   * When true, WASD always uses the sprint radius/target without holding the
   * extend key (Shift). Extend key / latch still work but are not required.
   */
  alwaysSprint?: boolean;
}

export interface JoystickBinding {
  id: string;
  type: "joystick";
  label: string;
  keys: {
    up: string;
    down: string;
    left: string;
    right: string;
  };
  x: number;
  y: number;
  radius: number;
  /** Optional sprint-style extend: snap finger to target while key held. */
  extend?: JoystickExtend | null;
}

export interface AimBinding {
  id: string;
  type: "aim";
  label: string;
  sector: KeymapRect;
  /** Normalized handle/marker radius on overlay (0..1 of min video dimension). */
  radius: number;
  sensitivityX: number;
  sensitivityY: number;
  invertY: boolean;
  /**
   * Single key that toggles camera ↔ free mouse.
   * Do not use Escape — browser blocks requestPointerLock from Esc.
   */
  toggleKey: string;
}

/**
 * Programmable UI mode (backpack / map / …): one key toggles ON↔OFF taps
 * at two different screen points; optional camera pause + trigger blacklist.
 */
export interface ProgramBinding {
  id: string;
  type: "program";
  label: string;
  /** Keyboard event.code or MouseN token. */
  key: string;
  /** Normalized open tap (0..1). */
  onX: number;
  onY: number;
  /** Normalized close tap (0..1). */
  offX: number;
  offY: number;
  radius: number;
  /** Release pointer-lock camera while mode is open (default true). */
  releaseCamera: boolean;
  /** Other binding ids blocked while this mode is active. */
  blockBindingIds: string[];
}

/** Mouse wheel → vertical swipe gesture on the device screen. */
export interface WheelBinding {
  id: string;
  type: "wheel";
  label: string;
  /** Shared X for both endpoints — always a straight vertical line (0..1). */
  x: number;
  /** Normalized top endpoint of the swipe range (0..1). */
  topY: number;
  /** Normalized bottom endpoint of the swipe range (0..1). */
  bottomY: number;
  /** Half-width of the rectangular hover/activation zone (0..1 of video width). */
  hitWidth: number;
  /** Drag-handle visual size in edit mode (normalized). */
  radius: number;
  /** Multiplier for wheel deltaY → pixels. */
  sensitivity: number;
  /** When true, wheel up swipes down on device (and vice versa). */
  invertY: boolean;
}

export type KeymapBinding =
  | TapBinding
  | JoystickBinding
  | AimBinding
  | WheelBinding
  | ProgramBinding
  | AuxBinding;

/** @deprecated Use KeymapBinding */
export type KeymapZone = KeymapBinding;
/** @deprecated Use KeymapBindingType */
export type KeymapZoneType = KeymapBindingType;

export interface KeymapProfile {
  id: string;
  name: string;
  bindings: KeymapBinding[];
}

export interface KeymapStore {
  version: 2;
  activeProfileId: string | null;
  profiles: KeymapProfile[];
}

export interface AndroGameAPI {
  devices: {
    list: () => Promise<DeviceInfo[]>;
    onChanged: (callback: (devices: DeviceInfo[]) => void) => () => void;
  };
  session: {
    connect: (serial: string) => Promise<SessionInfo>;
    disconnect: () => Promise<void>;
    status: () => Promise<
      | { connected: false }
      | ({ connected: true } & VideoSize & {
          serial: string | null;
          deviceName?: string;
        })
    >;
    subscribeVideo: () => Promise<void>;
    /** Start audio pump when settings.audioEnabled (no-op if audio off/failed). */
    subscribeAudio: () => Promise<AudioStreamStatus>;
    onVideoSize: (callback: (size: VideoSize) => void) => () => void;
    onVideoMetadata: (callback: (metadata: VideoMetadata) => void) => () => void;
    onVideoPacket: (callback: (packet: VideoPacketMessage) => void) => () => void;
    /** Batched packets (Phase B) — preferred high-throughput path. */
    onVideoPacketBatch: (
      callback: (batch: VideoPacketBatchMessage) => void,
    ) => () => void;
    onVideoEnd: (callback: () => void) => () => void;
    onVideoError: (callback: (message: string) => void) => () => void;
    onAudioPacketBatch: (
      callback: (batch: AudioPacketBatchMessage) => void,
    ) => () => void;
    onAudioStatus: (callback: (status: AudioStreamStatus) => void) => () => void;
    onAudioEnd: (callback: () => void) => () => void;
  };
  control: {
    injectTouch: (message: TouchInjectMessage) => Promise<void>;
    /** Fire-and-forget aim moves — no IPC roundtrip. */
    injectTouchFire: (message: TouchInjectMessage) => void;
    /** Same-tick Up/Down/Move sequence on the main process. */
    injectTouchBatch: (messages: TouchInjectMessage[]) => void;
    injectTap: (x: number, y: number) => Promise<void>;
    /** Native scrcpy scroll (wheel) at pointer position in video pixels. */
    injectScroll: (message: ScrollInjectMessage) => Promise<void>;
    injectText: (text: string) => Promise<void>;
    injectKeyCode: (message: KeyInjectMessage) => Promise<void>;
    /** Turn phone display panel off/on without stopping the stream. */
    setScreenPower: (off: boolean) => Promise<ScreenPowerResult>;
    getScreenPowerOff: () => Promise<boolean>;
  };
  settings: {
    get: () => Promise<StreamSettings>;
    update: (
      partial: Partial<StreamSettings>,
    ) => Promise<SettingsUpdateResult>;
  };
  usb: {
    getInfo: (serial: string, forceRefresh?: boolean) => Promise<UsbPortInfo>;
  };
  window: {
    setFullscreen: (value: boolean) => Promise<void>;
    getFullscreen: () => Promise<boolean>;
    onFullscreenChanged: (callback: (value: boolean) => void) => () => void;
  };
}

declare global {
  interface Window {
    androgame: AndroGameAPI;
  }
}

export {};
