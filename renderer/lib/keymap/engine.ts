import {
  AndroidMotionEventAction,
  AndroidMotionEventButton,
} from "@yume-chan/scrcpy";
import type {
  AimBinding,
  AuxBinding,
  JoystickBinding,
  KeymapProfile,
  ProgramBinding,
  TapBinding,
  WheelBinding,
} from "@/types/androgame";
import {
  bindingCenterPixels,
  isPointInWheelHitRect,
  mouseButtonToken,
  POINTER_IDS,
  resolveAimToggleKey,
  wheelGeometryPixels,
} from "@/lib/keymap/storage";
import { describeError, notifyError } from "@/lib/notify";
import { mapPointerToVideo } from "@/lib/stream/pointer-map";
import { buildScrollInjectFromWheel } from "@/lib/stream/wheel-scroll";
import { AimController } from "@/lib/keymap/aim";

/** Min |deltaY| (after sensitivity) to fire one edge→edge stroke. */
const WHEEL_STROKE_MIN_DY = 1;
/** Pause between Down/Move/Up so Android treats it as a swipe, not a tap. */
const WHEEL_STROKE_STEP_MS = 28;

/**
 * Global registry key for the single active engine. Stored on globalThis (not
 * module scope) so it survives Next.js HMR: a reloaded module can still find
 * and dispose a leaked engine created by the previous build.
 */
const ACTIVE_ENGINE_KEY = "__androgameActiveKeymapEngine__";

function getRegisteredEngine(): { dispose: () => void } | null {
  return (
    ((globalThis as Record<string, unknown>)[ACTIVE_ENGINE_KEY] as
      | { dispose: () => void }
      | null
      | undefined) ?? null
  );
}

function setRegisteredEngine(engine: { dispose: () => void } | null): void {
  (globalThis as Record<string, unknown>)[ACTIVE_ENGINE_KEY] = engine;
}

/** Kill any leaked engine (HMR / unmount race). Safe when not in play. */
export function disposeRegisteredKeymapEngine(): void {
  const previous = getRegisteredEngine();
  if (!previous) return;
  try {
    previous.dispose();
  } catch {
    // Already partially torn down.
  }
  setRegisteredEngine(null);
  if (document.pointerLockElement) {
    document.exitPointerLock();
  }
}

export interface KeymapEngineOptions {
  videoWidth: number;
  videoHeight: number;
  wheelInvertY?: boolean;
  getLockTarget?: () => HTMLElement | null;
  onAimLockChange?: (locked: boolean) => void;
  onAimWantLockChange?: (wantsLock: boolean) => void;
  /** Ids of program bindings currently in open (ON) state. */
  onProgramActiveChange?: (activeIds: string[]) => void;
  /** True while any active program paused the camera (free mouse). */
  onProgramCameraPauseChange?: (paused: boolean) => void;
  /** Last tap/hold parent that arms aux overlays (null = none). */
  onParentContextChange?: (parentId: string | null) => void;
}

export class KeymapEngine {
  private profile: KeymapProfile;
  private videoWidth: number;
  private videoHeight: number;
  private getLockTarget: () => HTMLElement | null;
  private onAimLockChange?: (locked: boolean) => void;
  private onAimWantLockChange?: (wantsLock: boolean) => void;
  private onProgramActiveChange?: (activeIds: string[]) => void;
  private onProgramCameraPauseChange?: (paused: boolean) => void;
  private onParentContextChange?: (parentId: string | null) => void;
  private wheelInvertY = false;

  /** program binding id → open (true after ON tap). */
  private programActive = new Map<string, boolean>();
  /** Nested camera pauses from program.releaseCamera. */
  private cameraPauseDepth = 0;
  private cameraWasLockedOnFirstPause = false;
  /** Last tap/hold id pressed — arms aux triggers that list it as parent. */
  private lastParentContextId: string | null = null;

  private pressedKeys = new Set<string>();
  private holdPointers = new Map<string, bigint>();
  /** Pixel point for Up — needed when several aux share one key. */
  private holdReleasePoint = new Map<string, { x: number; y: number }>();
  private nextTapPointer: bigint = POINTER_IDS.tapBase;
  private joystickRafId: number | null = null;
  private joystickDown = false;
  private joystickVector = { x: 0, y: 0 };
  private joystickBinding: JoystickBinding | null = null;
  /** Serializes joystick Down/Move/Up so RAF and key handlers cannot race. */
  private joystickInjectChain: Promise<void> = Promise.resolve();
  /** Sticky snap latch for extend mode tap/combined. */
  private extendLatched = false;
  private extendDownAt = 0;

  /** Wheel → discrete edge-to-edge strokes (coalesce per frame, timed Down→Move→Up). */
  private wheelPendingDy = 0;
  private wheelRafId: number | null = null;
  private wheelStrokeChain: Promise<void> = Promise.resolve();
  private wheelStrokeActive = false;
  private wheelStrokeX = 0;
  private wheelStrokeY = 0;
  private aim: AimController | null = null;
  private disposed = false;
  /** True only while play session owns listeners / injects. */
  private active = true;
  /** Bumped on hardStop — aborts in-flight async injects. */
  private sessionGen = 0;
  /** Debounce window blur — bare Alt briefly steals focus (Win menu bar). */
  private blurSoftTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Chromium synthesizes keyup/mouseup for every held key/button when entering
   * or exiting pointer lock — that used to Up active holds mid-fight.
   */
  private suppressInputReleaseUntil = 0;

  private onKeyDown = (event: KeyboardEvent) => {
    void this.handleKeyDown(event);
  };
  private onKeyUp = (event: KeyboardEvent) => {
    void this.handleKeyUp(event);
  };
  private onMouseDown = (event: MouseEvent) => {
    void this.handleMouseDown(event);
  };
  private onMouseUp = (event: MouseEvent) => {
    void this.handleMouseUp(event);
  };
  private onContextMenu = (event: MouseEvent) => {
    if (!this.active || this.disposed) return;
    if (!this.isEventOnVideoSurface(event)) return;
    event.preventDefault();
  };

  /** LMB drag-selection steals Chromium pointer lock mid-fight — block it in play. */
  private onSelectStart = (event: Event) => {
    if (!this.active || this.disposed) return;
    event.preventDefault();
  };

  private onDragStart = (event: Event) => {
    if (!this.active || this.disposed) return;
    event.preventDefault();
  };

  private onAuxClick = (event: MouseEvent) => {
    if (!this.active || this.disposed) return;
    if (this.aimWantsPointerGuard()) {
      event.preventDefault();
      return;
    }
    if (this.isEventOnVideoSurface(event)) {
      event.preventDefault();
    }
  };

  private onWheel = (_event: WheelEvent) => {
    // Keymap wheel removed — do not steal scroll from the page/game.
  };

  private aimWantsPointerGuard(): boolean {
    const aim = this.aim;
    return !!aim && (aim.isLocked || aim.wantsLock);
  }

  /** Mouse bindings must not steal clicks from Settings / header / dialogs. */
  private isEventOnVideoSurface(event: Event): boolean {
    const target = event.target;
    if (!(target instanceof Node)) return false;
    const surface = this.getLockTarget();
    if (surface?.contains(target)) return true;
    // Fallback: only accept events on the session video host / canvas.
    if (target instanceof Element) {
      return !!target.closest("[data-androgame-video]");
    }
    return false;
  }
  private clearBlurSoftTimer(): void {
    if (this.blurSoftTimer === null) return;
    clearTimeout(this.blurSoftTimer);
    this.blurSoftTimer = null;
  }

  /** Ignore synthetic key/button releases after pointer-lock transitions. */
  private suppressInputReleases(ms = 220): void {
    this.suppressInputReleaseUntil = Math.max(
      this.suppressInputReleaseUntil,
      performance.now() + ms,
    );
  }

  private shouldIgnoreSyntheticRelease(token: string): boolean {
    if (performance.now() >= this.suppressInputReleaseUntil) return false;
    return this.pressedKeys.has(token) || this.holdPointers.has(token);
  }

  private onPointerLockChange = (): void => {
    if (!this.active || this.disposed) return;
    this.suppressInputReleases(220);
  };

  private onBlur = () => {
    if (!this.active || this.disposed) return;
    // Soft-aim ONLY — never releaseAll. Soft releaseAll used to drop every
    // hold/joystick mid-fight (feels like keys+triggers "don't work together").
    this.clearBlurSoftTimer();
    this.blurSoftTimer = setTimeout(() => {
      this.blurSoftTimer = null;
      if (!this.active || this.disposed) return;
      if (document.hasFocus() && document.visibilityState === "visible") return;
      void this.aim?.suspend();
    }, 120);
  };
  private onFocus = () => {
    this.clearBlurSoftTimer();
  };
  private onVisibility = () => {
    if (!this.active || this.disposed) return;
    if (document.visibilityState === "hidden") {
      this.clearBlurSoftTimer();
      void this.aim?.suspend();
    }
  };

  constructor(profile: KeymapProfile, options: KeymapEngineOptions) {
    this.profile = profile;
    this.videoWidth = options.videoWidth;
    this.videoHeight = options.videoHeight;
    this.getLockTarget = options.getLockTarget ?? (() => null);
    this.onAimLockChange = options.onAimLockChange;
    this.onAimWantLockChange = options.onAimWantLockChange;
    this.onProgramActiveChange = options.onProgramActiveChange;
    this.onProgramCameraPauseChange = options.onProgramCameraPauseChange;
    this.onParentContextChange = options.onParentContextChange;
    this.wheelInvertY = !!options.wheelInvertY;
    this.active = true;
    // Dispose any leaked engine (HMR reload / accidental double-mount) so that
    // only one instance owns window listeners + pointer lock. Stacked capture
    // listeners with stopPropagation otherwise eat all input, making both play
    // and off mode feel completely dead.
    const previous = getRegisteredEngine();
    if (previous && previous !== this) {
      try {
        previous.dispose();
      } catch {
        // Old instance may already be partially torn down.
      }
    }
    setRegisteredEngine(this);
    this.attach();
    this.syncAimController();
  }

  updateProfile(profile: KeymapProfile): void {
    this.profile = profile;
    this.syncAimController();
  }

  updateVideoSize(width: number, height: number): void {
    this.videoWidth = width;
    this.videoHeight = height;
    this.aim?.updateVideoSize(width, height);
  }

  updateWheelInvertY(invertY: boolean): void {
    this.wheelInvertY = invertY;
  }

  /**
   * Sync hard stop before leaving play: no more injects, aim finger Up,
   * pointer lock exited. Safe to call multiple times.
   */
  hardStop(): void {
    if (!this.active && this.disposed) return;
    this.sessionGen += 1;
    this.active = false;
    // Detach immediately — otherwise capture listeners keep eating UI clicks
    // (Settings, etc.) after play is logically stopped but before React unmount.
    this.detach();
    this.stopJoystickLoop();

    // Snapshot state for sync finger release (do not await).
    const joystick = this.joystickBinding ?? this.findJoystick();
    const joystickWasDown = this.joystickDown;
    const joystickCenter = joystick
      ? bindingCenterPixels(joystick, this.videoWidth, this.videoHeight)
      : null;
    const holds = [...this.holdPointers.entries()].map(([code, pointerId]) => {
      const hold = this.profile.bindings.find(
        (b): b is TapBinding => b.type === "hold" && b.key === code,
      );
      return { hold, pointerId };
    });
    const aimFinger = this.aim?.snapshotFinger() ?? {
      down: false,
      x: 0,
      y: 0,
    };

    this.joystickDown = false;
    this.joystickVector = { x: 0, y: 0 };
    this.joystickBinding = null;
    this.holdPointers.clear();
    this.holdReleasePoint.clear();
    this.pressedKeys.clear();
    this.extendLatched = false;
    this.extendDownAt = 0;
    this.clearParentContext();
    this.resetProgramModes();

    if (this.wheelRafId !== null) {
      cancelAnimationFrame(this.wheelRafId);
      this.wheelRafId = null;
    }
    this.wheelPendingDy = 0;
    const wheelWasActive = this.wheelStrokeActive;
    const wheelX = this.wheelStrokeX;
    const wheelY = this.wheelStrokeY;
    this.wheelStrokeActive = false;

    // Aim first — exits pointer lock + cancels flush (force Up inside aim).
    this.aim?.hardStop();

    // Belt-and-suspenders: engine always force-Ups aim if it was down
    // (aim injectTouch is gated and would miss after active=false).
    if (aimFinger.down) {
      void this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId: POINTER_IDS.aim,
        pointerX: aimFinger.x,
        pointerY: aimFinger.y,
        pressure: 0,
        buttons: 0,
      });
    }

    if (joystickWasDown && joystickCenter) {
      void this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId: POINTER_IDS.joystick,
        pointerX: joystickCenter.x,
        pointerY: joystickCenter.y,
        pressure: 0,
        buttons: 0,
      });
    }

    if (wheelWasActive) {
      void this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId: POINTER_IDS.wheel,
        pointerX: wheelX || this.videoWidth * 0.5,
        pointerY: wheelY || this.videoHeight * 0.5,
        pressure: 0,
        buttons: 0,
      });
    }

    for (const { hold, pointerId } of holds) {
      if (!hold) continue;
      const center = bindingCenterPixels(
        hold,
        this.videoWidth,
        this.videoHeight,
      );
      void this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId,
        pointerX: center.x,
        pointerY: center.y,
        pressure: 0,
        buttons: 0,
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // hardStop detaches + releases touches; always dispose aim after.
    this.hardStop();
    this.aim?.dispose();
    this.aim = null;
    if (getRegisteredEngine() === this) {
      setRegisteredEngine(null);
    }
  }

  private detach(): void {
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("mousedown", this.onMouseDown, true);
    window.removeEventListener("mouseup", this.onMouseUp, true);
    window.removeEventListener("auxclick", this.onAuxClick, true);
    window.removeEventListener("contextmenu", this.onContextMenu, true);
    window.removeEventListener("wheel", this.onWheel, true);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("focus", this.onFocus);
    document.removeEventListener("visibilitychange", this.onVisibility);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    this.clearBlurSoftTimer();
    document.removeEventListener("selectstart", this.onSelectStart, true);
    document.removeEventListener("dragstart", this.onDragStart, true);
  }

  private attach(): void {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("mousedown", this.onMouseDown, true);
    window.addEventListener("mouseup", this.onMouseUp, true);
    window.addEventListener("auxclick", this.onAuxClick, true);
    window.addEventListener("contextmenu", this.onContextMenu, true);
    // Wheel keymap removed — no capture listener.
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("focus", this.onFocus);
    document.addEventListener("visibilitychange", this.onVisibility);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    document.addEventListener("selectstart", this.onSelectStart, true);
    document.addEventListener("dragstart", this.onDragStart, true);
  }

  private findAim(): AimBinding | undefined {
    return this.profile.bindings.find((b): b is AimBinding => b.type === "aim");
  }

  private findJoystick(): JoystickBinding | undefined {
    return this.profile.bindings.find(
      (b): b is JoystickBinding => b.type === "joystick",
    );
  }

  private findWheel(): WheelBinding | undefined {
    return this.profile.bindings.find(
      (b): b is WheelBinding => b.type === "wheel",
    );
  }

  private reportError(error: unknown): void {
    notifyError(
      "keymap-engine",
      describeError(error, "Keymap: не вдалося надіслати дію на пристрій"),
      4000,
      error,
    );
  }

  private async injectTouch(params: {
    action: number;
    pointerId: bigint;
    pointerX: number;
    pointerY: number;
    pressure: number;
    buttons: number;
  }): Promise<void> {
    if (this.disposed || !this.active) return;
    await this.injectTouchForce(params);
  }

  /** Teardown / Up injects that must still reach the device after hardStop. */
  private async injectTouchForce(params: {
    action: number;
    pointerId: bigint;
    pointerX: number;
    pointerY: number;
    pressure: number;
    buttons: number;
  }): Promise<void> {
    if (!window.androgame) return;
    try {
      await window.androgame.control.injectTouch({
        action: params.action,
        pointerId: params.pointerId,
        pointerX: params.pointerX,
        pointerY: params.pointerY,
        pressure: params.pressure,
        actionButton: params.buttons,
        buttons: params.buttons,
      });
    } catch (error) {
      this.reportError(error);
    }
  }

  /** Aim Move — fire-and-forget (no invoke roundtrip). */
  private injectTouchFire(params: {
    action: number;
    pointerId: bigint;
    pointerX: number;
    pointerY: number;
    pressure: number;
    buttons: number;
  }): void {
    if (!window.androgame?.control.injectTouchFire) return;
    window.androgame.control.injectTouchFire({
      action: params.action,
      pointerId: params.pointerId,
      pointerX: params.pointerX,
      pointerY: params.pointerY,
      pressure: params.pressure,
      actionButton: params.buttons,
      buttons: params.buttons,
    });
  }

  /** Aim edge-reset — same-tick batch on the control channel. */
  private injectTouchBatch(
    messages: {
      action: number;
      pointerId: bigint;
      pointerX: number;
      pointerY: number;
      pressure: number;
      buttons: number;
    }[],
  ): void {
    if (!window.androgame?.control.injectTouchBatch) return;
    window.androgame.control.injectTouchBatch(
      messages.map((params) => ({
        action: params.action,
        pointerId: params.pointerId,
        pointerX: params.pointerX,
        pointerY: params.pointerY,
        pressure: params.pressure,
        actionButton: params.buttons,
        buttons: params.buttons,
      })),
    );
  }

  private async injectTap(x: number, y: number, pointerId: bigint): Promise<void> {
    const gen = this.sessionGen;
    await this.injectTouch({
      action: AndroidMotionEventAction.Down,
      pointerId,
      pointerX: x,
      pointerY: y,
      pressure: 1,
      buttons: AndroidMotionEventButton.Primary,
    });
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, 35);
    });
    // Always release with force if session stopped mid-tap (hardStop bumps gen).
    if (gen !== this.sessionGen || !this.active || this.disposed) {
      await this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId,
        pointerX: x,
        pointerY: y,
        pressure: 0,
        buttons: 0,
      });
      return;
    }
    await this.injectTouch({
      action: AndroidMotionEventAction.Up,
      pointerId,
      pointerX: x,
      pointerY: y,
      pressure: 0,
      buttons: 0,
    });
  }

  private allocateTapPointer(): bigint {
    const held = new Set(this.holdPointers.values());
    for (let i = 0; i < 41; i++) {
      const id = this.nextTapPointer;
      this.nextTapPointer = id + 1n;
      if (this.nextTapPointer > POINTER_IDS.tapBase + 40n) {
        this.nextTapPointer = POINTER_IDS.tapBase;
      }
      // Never reuse an id still owned by an active hold (would Up that finger).
      if (!held.has(id)) return id;
    }
    return this.nextTapPointer;
  }

  private isJoystickKey(code: string, joystick: JoystickBinding): boolean {
    const { up, down, left, right } = joystick.keys;
    return code === up || code === down || code === left || code === right;
  }

  private isExtendKey(code: string, joystick: JoystickBinding): boolean {
    const extend = joystick.extend;
    return !!extend?.enabled && !!extend.key && extend.key === code;
  }

  private hasJoystickDirection(joystick: JoystickBinding): boolean {
    const keys = this.pressedKeys;
    return (
      keys.has(joystick.keys.up) ||
      keys.has(joystick.keys.down) ||
      keys.has(joystick.keys.left) ||
      keys.has(joystick.keys.right)
    );
  }

  private isExtendActive(joystick: JoystickBinding): boolean {
    const extend = joystick.extend;
    if (!extend?.enabled) return false;
    // Always-sprint: sprint radius only while WASD is held — never sticky latch.
    // (Returning true while idle made it feel like «фіксація» even in hold mode.)
    if (extend.alwaysSprint) {
      return this.hasJoystickDirection(joystick);
    }
    if (!extend.key) return false;
    const held = this.pressedKeys.has(extend.key);
    const mode = extend.mode ?? "hold";
    if (mode === "hold") return held;
    if (mode === "tap") return this.extendLatched;
    return this.extendLatched || held;
  }

  private updateJoystickVector(joystick: JoystickBinding): void {
    const keys = this.pressedKeys;
    let x = 0;
    let y = 0;
    if (keys.has(joystick.keys.up)) y -= 1;
    if (keys.has(joystick.keys.down)) y += 1;
    if (keys.has(joystick.keys.left)) x -= 1;
    if (keys.has(joystick.keys.right)) x += 1;
    this.joystickVector = { x, y };
  }

  private enqueueJoystickWork(work: () => Promise<void>): Promise<void> {
    this.joystickInjectChain = this.joystickInjectChain
      .then(work, work)
      .catch(() => {});
    return this.joystickInjectChain;
  }

  private scheduleJoystickLoop(): void {
    if (this.joystickRafId !== null || !this.active || this.disposed) return;
    const loop = () => {
      this.joystickRafId = null;
      if (!this.active || this.disposed) return;
      const joystick = this.joystickBinding ?? this.findJoystick();
      if (!joystick || !this.joystickDown) return;
      void this.tickJoystick(joystick).then(() => {
        if (this.joystickDown && this.active && !this.disposed) {
          this.joystickRafId = requestAnimationFrame(loop);
        }
      });
    };
    this.joystickRafId = requestAnimationFrame(loop);
  }

  private stopJoystickLoop(): void {
    if (this.joystickRafId !== null) {
      cancelAnimationFrame(this.joystickRafId);
      this.joystickRafId = null;
    }
  }

  private async startJoystick(joystick: JoystickBinding): Promise<void> {
    return this.enqueueJoystickWork(async () => {
      if (!this.active || this.disposed) return;
      this.joystickBinding = joystick;
      if (this.joystickDown) {
        await this.tickJoystickInner(joystick);
        this.scheduleJoystickLoop();
        return;
      }
      const gen = this.sessionGen;
      const center = bindingCenterPixels(
        joystick,
        this.videoWidth,
        this.videoHeight,
      );
      await this.injectTouch({
        action: AndroidMotionEventAction.Down,
        pointerId: POINTER_IDS.joystick,
        pointerX: center.x,
        pointerY: center.y,
        pressure: 1,
        buttons: AndroidMotionEventButton.Primary,
      });
      if (gen !== this.sessionGen || !this.active || this.disposed) {
        void this.injectTouchForce({
          action: AndroidMotionEventAction.Up,
          pointerId: POINTER_IDS.joystick,
          pointerX: center.x,
          pointerY: center.y,
          pressure: 0,
          buttons: 0,
        });
        return;
      }
      this.joystickDown = true;
      await this.tickJoystickInner(joystick);
      this.scheduleJoystickLoop();
    });
  }

  private async tickJoystick(joystick: JoystickBinding): Promise<void> {
    return this.enqueueJoystickWork(() => this.tickJoystickInner(joystick));
  }

  private async tickJoystickInner(joystick: JoystickBinding): Promise<void> {
    if (!this.joystickDown || !this.active || this.disposed) return;
    const { x, y } = this.joystickVector;

    if (x === 0 && y === 0) {
      await this.stopJoystickInner(joystick);
      return;
    }

    const extend = joystick.extend;
    const extendActive = this.isExtendActive(joystick);

    const center = bindingCenterPixels(
      joystick,
      this.videoWidth,
      this.videoHeight,
    );

    let pointerX: number;
    let pointerY: number;
    if (extendActive && extend) {
      const followDirection = extend.followDirection !== false;
      if (!followDirection) {
        // Legacy: lock finger on the orange marker only (forward sprint).
        pointerX = extend.targetX * this.videoWidth;
        pointerY = extend.targetY * this.videoHeight;
      } else {
        // Directional sprint: same WASD vector, radius = distance to marker.
        // Enables W+A / W+D while Shift (or other extend key) is held.
        const targetX = extend.targetX * this.videoWidth;
        const targetY = extend.targetY * this.videoHeight;
        const extendDist = Math.hypot(targetX - center.x, targetY - center.y);
        const walkRadius = center.radius * 0.65;
        const radius = Math.max(extendDist, walkRadius);
        const len = Math.hypot(x, y) || 1;
        pointerX = center.x + (x / len) * radius;
        pointerY = center.y + (y / len) * radius;
      }
    } else {
      const radius = center.radius * 0.65;
      pointerX = center.x + x * radius;
      pointerY = center.y + y * radius;
    }

    await this.injectTouch({
      action: AndroidMotionEventAction.Move,
      pointerId: POINTER_IDS.joystick,
      pointerX,
      pointerY,
      pressure: 1,
      buttons: AndroidMotionEventButton.Primary,
    });
  }

  private async stopJoystick(joystick: JoystickBinding): Promise<void> {
    return this.enqueueJoystickWork(() => this.stopJoystickInner(joystick));
  }

  private async stopJoystickInner(joystick: JoystickBinding): Promise<void> {
    this.stopJoystickLoop();
    if (!this.joystickDown) return;
    const center = bindingCenterPixels(
      joystick,
      this.videoWidth,
      this.videoHeight,
    );
    await this.injectTouch({
      action: AndroidMotionEventAction.Up,
      pointerId: POINTER_IDS.joystick,
      pointerX: center.x,
      pointerY: center.y,
      pressure: 0,
      buttons: 0,
    });
    this.joystickDown = false;
    this.joystickVector = { x: 0, y: 0 };
    this.joystickBinding = null;
    this.extendLatched = false;
    this.extendDownAt = 0;
  }

  private syncAimController(): void {
    const binding = this.findAim();
    if (binding) {
      if (!this.aim) {
        this.aim = new AimController({
          binding,
          videoWidth: this.videoWidth,
          videoHeight: this.videoHeight,
          getLockTarget: this.getLockTarget,
          onLockChange: this.onAimLockChange,
          onWantLockChange: this.onAimWantLockChange,
          injectTouch: (params) => this.injectTouch(params),
          injectTouchForce: (params) => this.injectTouchForce(params),
          injectTouchFire: (params) => this.injectTouchFire(params),
          injectTouchBatch: (messages) => this.injectTouchBatch(messages),
        });
      } else {
        this.aim.updateBinding(binding);
        this.aim.updateVideoSize(this.videoWidth, this.videoHeight);
      }
      return;
    }
    if (this.aim) {
      this.aim.dispose();
      this.aim = null;
    }
  }

  private ensureAim(): AimController | null {
    this.syncAimController();
    return this.aim;
  }

  private findTapHold(token: string): TapBinding | undefined {
    return this.profile.bindings.find(
      (b): b is TapBinding =>
        (b.type === "tap" || b.type === "hold") && b.key === token,
    );
  }

  private findProgramByKey(token: string): ProgramBinding | undefined {
    return this.profile.bindings.find(
      (b): b is ProgramBinding => b.type === "program" && b.key === token,
    );
  }

  /** Only armed aux — unarmed keys must fall through to other bindings. */
  private findAuxByKey(token: string): AuxBinding | undefined {
    return this.profile.bindings.find(
      (b): b is AuxBinding =>
        b.type === "aux" && b.key === token && this.isAuxArmed(b),
    );
  }

  /**
   * Switch aux arming only when the pressed tap/hold is itself a parent of
   * some aux. Pressing a weapon without helpers must not hide the previous
   * armed aux (e.g. fire-mode stays after switching to weapon 3/4).
   */
  private noteParentContext(bindingId: string): void {
    const armsAnyAux = this.profile.bindings.some(
      (b): b is AuxBinding =>
        b.type === "aux" && b.parentBindingIds.includes(bindingId),
    );
    if (!armsAnyAux) return;
    if (this.lastParentContextId === bindingId) return;
    this.lastParentContextId = bindingId;
    this.onParentContextChange?.(bindingId);
  }

  private clearParentContext(): void {
    if (this.lastParentContextId === null) return;
    this.lastParentContextId = null;
    this.onParentContextChange?.(null);
  }

  private isAuxArmed(aux: AuxBinding): boolean {
    if (!this.lastParentContextId || aux.parentBindingIds.length === 0) {
      return false;
    }
    return aux.parentBindingIds.includes(this.lastParentContextId);
  }

  private emitProgramActive(): void {
    const ids = [...this.programActive.entries()]
      .filter(([, open]) => open)
      .map(([id]) => id);
    this.onProgramActiveChange?.(ids);
  }

  private resetProgramModes(): void {
    const hadPause = this.cameraPauseDepth > 0;
    this.programActive.clear();
    this.cameraPauseDepth = 0;
    this.cameraWasLockedOnFirstPause = false;
    this.emitProgramActive();
    if (hadPause) {
      this.onProgramCameraPauseChange?.(false);
    }
  }

  private getActiveBlockSet(): Set<string> {
    const blocked = new Set<string>();
    for (const [id, open] of this.programActive) {
      if (!open) continue;
      const binding = this.profile.bindings.find(
        (b): b is ProgramBinding => b.type === "program" && b.id === id,
      );
      if (!binding) continue;
      for (const blockId of binding.blockBindingIds) {
        blocked.add(blockId);
      }
    }
    return blocked;
  }

  private isBindingBlocked(bindingId: string): boolean {
    return this.getActiveBlockSet().has(bindingId);
  }

  private isAimToggleBlocked(): boolean {
    const aim = this.findAim();
    return !!aim && this.isBindingBlocked(aim.id);
  }

  private async pauseCameraForProgram(): Promise<void> {
    const aim = this.ensureAim();
    if (this.cameraPauseDepth === 0) {
      this.cameraWasLockedOnFirstPause = !!aim?.isLocked;
      // Flip freeMouse UI immediately — before unlock IPC.
      this.onProgramCameraPauseChange?.(true);
      if (aim?.isLocked || aim?.wantsLock) {
        this.suppressInputReleases(220);
        await aim.releaseToFreeMouse({ silent: true });
      }
    }
    this.cameraPauseDepth += 1;
  }

  private resumeCameraForProgram(): void {
    if (this.cameraPauseDepth <= 0) return;
    this.cameraPauseDepth -= 1;
    if (this.cameraPauseDepth > 0) return;
    this.onProgramCameraPauseChange?.(false);
    const shouldRelock = this.cameraWasLockedOnFirstPause;
    this.cameraWasLockedOnFirstPause = false;
    if (shouldRelock) {
      // Non-blocking — pointer lock arms on event, no 280ms await freeze.
      this.suppressInputReleases(220);
      this.ensureAim()?.requestLock();
    }
  }

  /** Instant Down→Up for program UI taps (no IPC await / no 35ms sleep). */
  private injectTapQuick(x: number, y: number, pointerId: bigint): void {
    this.injectHoldEdge(
      AndroidMotionEventAction.Down,
      pointerId,
      x,
      y,
      1,
      AndroidMotionEventButton.Primary,
    );
    const gen = this.sessionGen;
    window.setTimeout(() => {
      if (gen !== this.sessionGen || this.disposed) return;
      this.injectHoldEdge(
        AndroidMotionEventAction.Up,
        pointerId,
        x,
        y,
        0,
        0,
      );
    }, 28);
  }

  private async toggleProgram(binding: ProgramBinding): Promise<void> {
    const open = this.programActive.get(binding.id) === true;
    if (!open) {
      if (binding.releaseCamera) {
        await this.pauseCameraForProgram();
      }
      const pointerId = this.allocateTapPointer();
      this.injectTapQuick(
        binding.onX * this.videoWidth,
        binding.onY * this.videoHeight,
        pointerId,
      );
      this.programActive.set(binding.id, true);
      this.emitProgramActive();
      return;
    }

    const pointerId = this.allocateTapPointer();
    this.injectTapQuick(
      binding.offX * this.videoWidth,
      binding.offY * this.videoHeight,
      pointerId,
    );
    this.programActive.set(binding.id, false);
    this.emitProgramActive();
    if (binding.releaseCamera) {
      this.resumeCameraForProgram();
    }
  }

  /** Shared tap/hold inject for keyboard codes and MouseN tokens. */
  private async injectTapHold(binding: TapBinding): Promise<void> {
    const token = binding.key;
    if (!token || this.pressedKeys.has(token)) return;
    this.pressedKeys.add(token);
    // Weapon / context selection — arms dependent aux keys.
    this.noteParentContext(binding.id);

    const center = bindingCenterPixels(
      binding,
      this.videoWidth,
      this.videoHeight,
    );

    if (binding.type === "tap") {
      const pointerId = this.allocateTapPointer();
      // Fire-and-forget so other keys/holds are not blocked on IPC roundtrip.
      void this.injectTap(center.x, center.y, pointerId).finally(() => {
        this.pressedKeys.delete(token);
      });
      return;
    }

    const pointerId = this.allocateTapPointer();
    // Register before inject so keyup cannot race past an awaited Down.
    this.holdPointers.set(token, pointerId);
    this.holdReleasePoint.set(token, { x: center.x, y: center.y });
    this.injectHoldEdge(
      AndroidMotionEventAction.Down,
      pointerId,
      center.x,
      center.y,
      1,
      AndroidMotionEventButton.Primary,
    );
  }

  /** Prefer fire IPC; fall back to invoke if preload is stale. */
  private injectHoldEdge(
    action: number,
    pointerId: bigint,
    pointerX: number,
    pointerY: number,
    pressure: number,
    buttons: number,
  ): void {
    if (typeof window.androgame?.control.injectTouchFire === "function") {
      this.injectTouchFire({
        action,
        pointerId,
        pointerX,
        pointerY,
        pressure,
        buttons,
      });
      return;
    }
    void this.injectTouchForce({
      action,
      pointerId,
      pointerX,
      pointerY,
      pressure,
      buttons,
    });
  }

  private async releaseHold(token: string): Promise<void> {
    this.pressedKeys.delete(token);
    const pointerId = this.holdPointers.get(token);
    if (pointerId === undefined) return;

    this.holdPointers.delete(token);
    const stored = this.holdReleasePoint.get(token);
    this.holdReleasePoint.delete(token);

    let x: number;
    let y: number;
    if (stored) {
      x = stored.x;
      y = stored.y;
    } else {
      const hold = this.profile.bindings.find(
        (b): b is TapBinding => b.type === "hold" && b.key === token,
      );
      if (!hold) return;
      const center = bindingCenterPixels(
        hold,
        this.videoWidth,
        this.videoHeight,
      );
      x = center.x;
      y = center.y;
    }

    this.injectHoldEdge(
      AndroidMotionEventAction.Up,
      pointerId,
      x,
      y,
      0,
      0,
    );
  }

  /** Aux tap/hold — same key allowed on multiple aux; only the armed one runs. */
  private injectAux(aux: AuxBinding): void {
    const token = aux.key;
    if (!token || this.pressedKeys.has(token)) return;
    this.pressedKeys.add(token);

    const x = aux.x * this.videoWidth;
    const y = aux.y * this.videoHeight;
    const action = aux.action ?? "tap";

    if (action === "tap") {
      const pointerId = this.allocateTapPointer();
      void this.injectTap(x, y, pointerId).finally(() => {
        this.pressedKeys.delete(token);
      });
      return;
    }

    const pointerId = this.allocateTapPointer();
    this.holdPointers.set(token, pointerId);
    this.holdReleasePoint.set(token, { x, y });
    this.injectHoldEdge(
      AndroidMotionEventAction.Down,
      pointerId,
      x,
      y,
      1,
      AndroidMotionEventButton.Primary,
    );
  }

  private async handleKeyDown(event: KeyboardEvent): Promise<void> {
    if (event.repeat || this.disposed || !this.active) return;
    if (!this.videoWidth || !this.videoHeight) return;

    const code = event.code;
    const aim = this.ensureAim();

    // Stop Windows/Electron menu-bar focus steal — bare Alt must not drop camera.
    if (code === "AltLeft" || code === "AltRight") {
      event.preventDefault();
      return;
    }

    const program = this.findProgramByKey(code);
    if (program) {
      event.preventDefault();
      event.stopPropagation();
      await this.toggleProgram(program);
      return;
    }

    const aux = this.findAuxByKey(code);
    if (aux && !this.isBindingBlocked(aux.id)) {
      event.preventDefault();
      event.stopPropagation();
      this.injectAux(aux);
      return;
    }

    // One configurable toggleKey (default F1). Esc cannot arm lock (browser);
    // when locked, Esc still syncs free-mouse after Chromium exits pointer lock.
    const toggleKey = resolveAimToggleKey(this.findAim());
    if (aim && code === toggleKey) {
      if (this.isAimToggleBlocked()) return;
      event.preventDefault();
      event.stopPropagation();
      // Before lock flip — synthetic releases often arrive in the same tick.
      this.suppressInputReleases(220);
      await aim.toggleCameraOrFreeMouse();
      return;
    }
    if (code === "Escape" && aim && (aim.isLocked || aim.wantsLock)) {
      event.preventDefault();
      event.stopPropagation();
      this.suppressInputReleases(220);
      await aim.releaseToFreeMouse({ silent: true });
      return;
    }

    const joystick = this.findJoystick();
    if (joystick && this.isJoystickKey(code, joystick)) {
      if (this.isBindingBlocked(joystick.id)) return;
      event.preventDefault();
      event.stopPropagation();
      this.pressedKeys.add(code);
      this.updateJoystickVector(joystick);
      await this.startJoystick(joystick);
      return;
    }

    if (joystick && this.isExtendKey(code, joystick)) {
      if (this.isBindingBlocked(joystick.id)) return;
      event.preventDefault();
      event.stopPropagation();
      this.extendDownAt = performance.now();
      this.pressedKeys.add(code);
      if (this.joystickDown) {
        await this.tickJoystick(joystick);
      }
      return;
    }

    const tapHold = this.findTapHold(code);
    if (!tapHold) return;
    if (this.isBindingBlocked(tapHold.id)) return;

    event.preventDefault();
    event.stopPropagation();
    await this.injectTapHold(tapHold);
  }

  private async handleKeyUp(event: KeyboardEvent): Promise<void> {
    if (this.disposed || !this.active) return;
    const code = event.code;

    if (code === "AltLeft" || code === "AltRight") {
      event.preventDefault();
      return;
    }

    // Pointer-lock churn: keep holds/WASD alive through fake keyups.
    if (this.shouldIgnoreSyntheticRelease(code)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const joystick = this.findJoystick();
    if (joystick && this.isJoystickKey(code, joystick)) {
      event.preventDefault();
      event.stopPropagation();
      this.pressedKeys.delete(code);
      this.updateJoystickVector(joystick);
      const stillHeld =
        this.pressedKeys.has(joystick.keys.up) ||
        this.pressedKeys.has(joystick.keys.down) ||
        this.pressedKeys.has(joystick.keys.left) ||
        this.pressedKeys.has(joystick.keys.right);
      if (!stillHeld) {
        await this.stopJoystick(joystick);
      } else {
        await this.tickJoystick(joystick);
      }
      return;
    }

    if (joystick && this.isExtendKey(code, joystick)) {
      event.preventDefault();
      event.stopPropagation();
      this.pressedKeys.delete(code);

      const extend = joystick.extend;
      const mode = extend?.mode ?? "hold";
      const duration = performance.now() - this.extendDownAt;
      const TAP_MS = 250;

      // Hold / alwaysSprint must never leave a sticky latch (that feels like «фіксація»).
      if (mode === "hold" || extend?.alwaysSprint) {
        this.extendLatched = false;
      } else if (
        mode === "tap" ||
        (mode === "combined" && duration > 0 && duration < TAP_MS)
      ) {
        this.extendLatched = !this.extendLatched;
      }

      if (this.joystickDown) {
        await this.tickJoystick(joystick);
      }
      return;
    }

    await this.releaseHold(code);
  }

  private async handleMouseDown(event: MouseEvent): Promise<void> {
    if (this.disposed || !this.active) return;
    if (!this.videoWidth || !this.videoHeight) return;

    // Always suppress drag-selection while aiming / waiting to re-lock.
    // Chromium exits pointer lock when the page starts selecting text.
    if (this.aimWantsPointerGuard()) {
      event.preventDefault();
    }

    if (!this.isEventOnVideoSurface(event)) return;

    const aim = this.ensureAim();
    const token = mouseButtonToken(event.button);

    // Program mouse keys work even without aim lock (UI mode open = free mouse).
    const program = this.findProgramByKey(token);
    if (program) {
      event.preventDefault();
      event.stopPropagation();
      await this.toggleProgram(program);
      return;
    }

    const aux = this.findAuxByKey(token);
    if (aux && !this.isBindingBlocked(aux.id)) {
      event.preventDefault();
      event.stopPropagation();
      this.injectAux(aux);
      return;
    }

    // Camera is Esc-only — never request lock from a video click.
    // Free mouse / unlocked: do not steal mouse buttons — VideoCanvas owns touch.
    if (!aim?.isLocked) {
      return;
    }

    const tapHold = this.findTapHold(token);
    if (!tapHold) return;
    if (this.isBindingBlocked(tapHold.id)) return;

    event.preventDefault();
    event.stopPropagation();
    await this.injectTapHold(tapHold);
  }

  private async handleMouseUp(event: MouseEvent): Promise<void> {
    if (this.disposed || !this.active) return;
    if (this.aimWantsPointerGuard()) {
      event.preventDefault();
    }
    const token = mouseButtonToken(event.button);
    if (!this.holdPointers.has(token) && !this.pressedKeys.has(token)) return;
    // Pointer lock often synthesizes mouseup for LMB/RMB holds (fire/ADS).
    if (this.shouldIgnoreSyntheticRelease(token)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // Release even if pointer left the video (so hold cannot stick),
    // but do not stopPropagation for UI targets.
    const onVideo = this.isEventOnVideoSurface(event);
    if (onVideo) {
      event.preventDefault();
      event.stopPropagation();
    }
    await this.releaseHold(token);
  }

  async requestAimLock(): Promise<void> {
    if (!this.active || this.disposed) return;
    this.suppressInputReleases(220);
    this.ensureAim()?.requestLock();
  }

  async releaseAimLock(): Promise<void> {
    this.suppressInputReleases(220);
    await this.aim?.unlock();
  }

  /** Native scrcpy scroll when no «Колесо» binding in profile. */
  private async handleDefaultScroll(event: WheelEvent): Promise<void> {
    const surface = this.getLockTarget();
    if (!surface || !window.androgame?.control.injectScroll) return;

    const message = buildScrollInjectFromWheel(
      event,
      surface.getBoundingClientRect(),
      this.videoWidth,
      this.videoHeight,
      { invertY: this.wheelInvertY },
    );
    if (!message) return;

    event.preventDefault();
    event.stopPropagation();

    try {
      await window.androgame.control.injectScroll(message);
    } catch (error) {
      this.reportError(error);
    }
  }

  private scheduleWheelStrokeFlush(): void {
    if (this.disposed || !this.active || this.wheelRafId !== null) return;
    this.wheelRafId = requestAnimationFrame(() => {
      this.wheelRafId = null;
      void this.flushWheelStrokes();
    });
  }

  private isPointerInWheelZone(event: WheelEvent, wheel: WheelBinding): boolean {
    const surface = this.getLockTarget();
    if (!surface) return false;
    const mapped = mapPointerToVideo(
      event.clientX,
      event.clientY,
      surface.getBoundingClientRect(),
      this.videoWidth,
      this.videoHeight,
    );
    if (!mapped?.inside) return false;
    return isPointInWheelHitRect(
      mapped.pointerX,
      mapped.pointerY,
      wheel,
      this.videoWidth,
      this.videoHeight,
    );
  }

  private async handleWheel(event: WheelEvent): Promise<void> {
    if (this.disposed || !this.active) return;
    if (!this.videoWidth || !this.videoHeight) return;
    // Only consume wheel over the stream / while aiming — avoid stealing UI scroll.
    if (!this.isEventOnVideoSurface(event) && !this.aimWantsPointerGuard()) {
      return;
    }

    const wheel = this.findWheel();
    // Custom swipe only when: binding exists, aim unlocked, cursor in hit rect.
    const useCustomSwipe =
      !!wheel &&
      !this.aim?.isLocked &&
      this.isPointerInWheelZone(event, wheel);

    if (!useCustomSwipe || !wheel) {
      await this.handleDefaultScroll(event);
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    let dy = event.deltaY;
    if (event.deltaMode === 1) dy *= 16;
    if (event.deltaMode === 2) dy *= this.videoHeight;
    if (wheel.invertY) dy = -dy;

    this.wheelPendingDy += dy * wheel.sensitivity;
    this.scheduleWheelStrokeFlush();
  }

  /**
   * One frame → N discrete full strokes. Each stroke is timed Down→Move→Up
   * (same-tick batch is ignored by Android as tap/no-op).
   */
  private async flushWheelStrokes(): Promise<void> {
    if (this.disposed || !this.active) return;
    const wheel = this.findWheel();
    if (!wheel) {
      this.wheelPendingDy = 0;
      return;
    }

    const dy = this.wheelPendingDy;
    this.wheelPendingDy = 0;
    if (Math.abs(dy) < WHEEL_STROKE_MIN_DY) return;

    // Pixel deltas: ~100 per notch. Cap bursts so one flick ≠ dozens of strokes.
    const notches = Math.min(3, Math.max(1, Math.round(Math.abs(dy) / 80)));
    const direction = (dy > 0 ? 1 : -1) as 1 | -1;

    for (let i = 0; i < notches; i++) {
      if (this.disposed || !this.active) return;
      await this.enqueueWheelStroke(direction, wheel);
    }
  }

  private enqueueWheelStroke(
    direction: 1 | -1,
    wheel: WheelBinding,
  ): Promise<void> {
    this.wheelStrokeChain = this.wheelStrokeChain
      .then(() => this.fireWheelStroke(direction, wheel))
      .catch(() => {});
    return this.wheelStrokeChain;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });
  }

  /**
   * dy > 0 → swipe bottom→top; dy < 0 → top→bottom. Timed so MotionEvent
   * looks like a real drag; Up always at the destination edge (no inertia hold).
   */
  private async fireWheelStroke(
    direction: 1 | -1,
    wheel: WheelBinding,
  ): Promise<void> {
    if (this.disposed || !this.active) return;

    const geom = wheelGeometryPixels(
      wheel,
      this.videoWidth,
      this.videoHeight,
    );
    const x = geom.x;
    const startY = direction > 0 ? geom.bottomY : geom.topY;
    const endY = direction > 0 ? geom.topY : geom.bottomY;
    const midY = (startY + endY) / 2;

    this.wheelStrokeActive = true;
    this.wheelStrokeX = x;
    this.wheelStrokeY = startY;

    const gen = this.sessionGen;
    try {
      await this.injectTouch({
        action: AndroidMotionEventAction.Down,
        pointerId: POINTER_IDS.wheel,
        pointerX: x,
        pointerY: startY,
        pressure: 1,
        buttons: AndroidMotionEventButton.Primary,
      });
      if (gen !== this.sessionGen || !this.active) return;

      await this.sleep(WHEEL_STROKE_STEP_MS);
      if (gen !== this.sessionGen || !this.active) return;

      this.wheelStrokeY = midY;
      await this.injectTouch({
        action: AndroidMotionEventAction.Move,
        pointerId: POINTER_IDS.wheel,
        pointerX: x,
        pointerY: midY,
        pressure: 1,
        buttons: AndroidMotionEventButton.Primary,
      });
      if (gen !== this.sessionGen || !this.active) return;

      await this.sleep(WHEEL_STROKE_STEP_MS);
      if (gen !== this.sessionGen || !this.active) return;

      this.wheelStrokeY = endY;
      await this.injectTouch({
        action: AndroidMotionEventAction.Move,
        pointerId: POINTER_IDS.wheel,
        pointerX: x,
        pointerY: endY,
        pressure: 1,
        buttons: AndroidMotionEventButton.Primary,
      });
      if (gen !== this.sessionGen || !this.active) return;

      await this.sleep(WHEEL_STROKE_STEP_MS);
      if (gen !== this.sessionGen || !this.active) return;

      await this.injectTouch({
        action: AndroidMotionEventAction.Up,
        pointerId: POINTER_IDS.wheel,
        pointerX: x,
        pointerY: endY,
        pressure: 0,
        buttons: 0,
      });
    } finally {
      this.wheelStrokeActive = false;
      this.wheelStrokeY = endY;
    }
  }

  private async endWheelSwipe(): Promise<void> {
    this.wheelPendingDy = 0;
    if (this.wheelRafId !== null) {
      cancelAnimationFrame(this.wheelRafId);
      this.wheelRafId = null;
    }
    if (!this.wheelStrokeActive) return;
    await this.injectTouchForce({
      action: AndroidMotionEventAction.Up,
      pointerId: POINTER_IDS.wheel,
      pointerX: this.wheelStrokeX || this.videoWidth * 0.5,
      pointerY: this.wheelStrokeY || this.videoHeight * 0.5,
      pressure: 0,
      buttons: 0,
    });
    this.wheelStrokeActive = false;
  }

  async releaseAll(options?: { softAim?: boolean }): Promise<void> {
    if (this.disposed) return;
    const gen = this.sessionGen;
    const joystick = this.findJoystick();
    if (joystick) {
      await this.stopJoystick(joystick);
      if (gen !== this.sessionGen) return;
    }

    await this.endWheelSwipe();
    if (gen !== this.sessionGen) return;

    for (const [code, pointerId] of this.holdPointers) {
      const stored = this.holdReleasePoint.get(code);
      const hold = stored
        ? null
        : this.profile.bindings.find(
            (b): b is TapBinding => b.type === "hold" && b.key === code,
          );
      const point = stored
        ? stored
        : hold
          ? bindingCenterPixels(hold, this.videoWidth, this.videoHeight)
          : null;
      if (point) {
        await this.injectTouch({
          action: AndroidMotionEventAction.Up,
          pointerId,
          pointerX: point.x,
          pointerY: point.y,
          pressure: 0,
          buttons: 0,
        });
      }
    }
    this.holdPointers.clear();
    this.holdReleasePoint.clear();
    this.pressedKeys.clear();
    this.extendLatched = false;
    this.extendDownAt = 0;

    // softAim: Alt-Tab / blur — free mouse; Esc to restore camera.
    if (options?.softAim) {
      await this.aim?.suspend();
    } else {
      await this.aim?.unlock();
    }
  }
}
