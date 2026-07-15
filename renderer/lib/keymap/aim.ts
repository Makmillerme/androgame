import {
  AndroidMotionEventAction,
  AndroidMotionEventButton,
} from "@yume-chan/scrcpy";
import { toast } from "sonner";
import type { AimBinding } from "@/types/androgame";
import {
  formatKeyLabel,
  POINTER_IDS,
  resolveAimToggleKey,
  sectorRectPixels,
} from "@/lib/keymap/storage";

function formatAimToggleLabel(toggleKey: string): string {
  return formatKeyLabel(resolveAimToggleKey({ toggleKey }));
}

/** Throttle lock-lost / lock-fail toasts (Esc spam otherwise stacks). */
let lastLockLostToastAt = 0;
let lastLockFailToastAt = 0;
const LOCK_LOST_TOAST_MS = 4000;
const LOCK_FAIL_TOAST_MS = 2500;

function toastLockFail(message: string): void {
  const now = Date.now();
  if (now - lastLockFailToastAt < LOCK_FAIL_TOAST_MS) return;
  lastLockFailToastAt = now;
  toast.message(message);
}

/** Keep finger away from absolute sector edge before Up/Down recenter. */
const EDGE_MARGIN = 0.15;

/**
 * Base scale so sensitivity=1 feels smooth (desktop mouse DPI is high).
 * User slider multiplies on top of this.
 */
const BASE_SCALE = 0.35;

/** EMA factor for delta smoothing (higher = snappier, lower = smoother). */
const SMOOTH_ALPHA = 0.28;

/** Residual EMA decay after applying a flush step (higher = longer glide). */
const SMOOTH_DECAY = 0.55;

/** Do not inject touch until the mouse actually moves (avoids click = tap). */
const MOVE_START_THRESHOLD = 2;

/** Keep most of the delta after edge recenter (avoid speed dip). */
const RECENTER_DELTA_KEEP = 0.85;

/** Ignore mousemove this long after pointer lock (Chromium warp). */
const LOCK_MOVE_GRACE_MS = 72;

/** Extra window where large deltas are still treated as lock warps. */
const LOCK_SPIKE_EXTRA_MS = 140;

/** Hard drop: single event axis (px) — real flicks are many small events. */
const SPIKE_AXIS_MAX = 130;

/** Hard drop: manhattan |dx|+|dy| for one mousemove. */
const SPIKE_MANHATTAN_MAX = 200;

/** Drop if abs > max(floor, recentAbs * factor) after warm-up. */
const SPIKE_RELATIVE_FACTOR = 6.5;
const SPIKE_RELATIVE_FLOOR = 48;

/** Cap one flush step so a bad EMA cannot fling look across the sector. */
const MAX_FLUSH_STEP_FRAC = 0.1;

export interface AimInjectParams {
  action: number;
  pointerId: bigint;
  pointerX: number;
  pointerY: number;
  pressure: number;
  buttons: number;
}

export interface AimControllerOptions {
  binding: AimBinding;
  videoWidth: number;
  videoHeight: number;
  getLockTarget: () => HTMLElement | null;
  onLockChange?: (locked: boolean) => void;
  /** Fired when wantLock flips (Esc free-mouse vs camera intent). */
  onWantLockChange?: (wantsLock: boolean) => void;
  injectTouch: (params: AimInjectParams) => Promise<void>;
  /** Teardown / stale-gen Up that must bypass play gates. */
  injectTouchForce?: (params: AimInjectParams) => Promise<void>;
  /** One-way Move inject (no IPC await). */
  injectTouchFire: (params: AimInjectParams) => void;
  /** Same-tick Up/Down/Move on device control channel. */
  injectTouchBatch: (messages: AimInjectParams[]) => void;
}

export class AimController {
  private binding: AimBinding;
  private videoWidth: number;
  private videoHeight: number;
  private getLockTarget: () => HTMLElement | null;
  private onLockChange?: (locked: boolean) => void;
  private onWantLockChange?: (wantsLock: boolean) => void;
  private injectTouch: (params: AimInjectParams) => Promise<void>;
  private injectTouchForce: (params: AimInjectParams) => Promise<void>;
  private injectTouchFire: (params: AimInjectParams) => void;
  private injectTouchBatch: (messages: AimInjectParams[]) => void;

  private locked = false;
  /** Play-mode intent: keep trying to restore pointer lock after Alt-Tab. */
  private wantLock = false;
  private reacquireAttached = false;
  /** Virtual finger is down on the device (only after real mouse movement). */
  private fingerDown = false;
  private fingerX = 0;
  private fingerY = 0;
  private pendingDx = 0;
  private pendingDy = 0;
  private smoothDx = 0;
  private smoothDy = 0;
  private accumulatedMove = 0;
  private rafId: number | null = null;
  private disposed = false;
  /** Bumped on every hardStop — aborts in-flight flush / unlock injects. */
  private sessionGen = 0;
  private lockElement: HTMLElement | null = null;
  /** Ordered batches (Up/Down/Move) that must not be coalesced away. */
  private pendingBatches: AimInjectParams[][] = [];
  /** Latest Move pose — older pending Moves are overwritten. */
  private coalescedMove: AimInjectParams | null = null;
  private drainScheduled = false;

  private onMouseMove = (event: MouseEvent) => {
    if (this.disposed || !this.locked) return;
    // Clicks without movement must not start camera or inject touch.
    if (event.movementX === 0 && event.movementY === 0) return;

    const now = performance.now();
    // Short grace after lock — long waits felt like a freeze.
    if (now < this.ignoreMoveUntil) return;

    const mx = event.movementX;
    const my = event.movementY;
    const absX = Math.abs(mx);
    const absY = Math.abs(my);
    const abs = absX + absY;

    // Always-on hard cap: OS/Chromium warps are single huge events.
    if (absX > SPIKE_AXIS_MAX || absY > SPIKE_AXIS_MAX || abs > SPIKE_MANHATTAN_MAX) {
      return;
    }
    // Shortly after lock, also drop medium spikes (recenter residue).
    if (abs > 72 && now < this.ignoreMoveUntil + LOCK_SPIKE_EXTRA_MS) {
      return;
    }
    // Relative to recent motion — mid-fight rare warps without freezing flicks.
    if (
      this.recentMoveAbs > 3 &&
      abs > Math.max(SPIKE_RELATIVE_FLOOR, this.recentMoveAbs * SPIKE_RELATIVE_FACTOR)
    ) {
      return;
    }

    this.recentMoveAbs = this.recentMoveAbs * 0.88 + abs * 0.12;
    this.accumulatedMove += abs;

    const sensX = this.binding.sensitivityX * BASE_SCALE;
    const sensY =
      this.binding.sensitivityY *
      BASE_SCALE *
      (this.binding.invertY ? -1 : 1);
    this.pendingDx += mx * sensX;
    this.pendingDy += my * sensY;
    this.scheduleFlush();
  };

  /** When Esc frees the mouse, suppress duplicate soft-unlock handling. */
  private freeMouseEscUntil = 0;
  /** Ignore mousemove after requestPointerLock (Chromium warp spike). */
  private ignoreMoveUntil = 0;
  /** EMA of accepted |movement| — relative spike detection. */
  private recentMoveAbs = 0;
  /** Last aim finger pose — restore here instead of sector center (no look snap). */
  private savedFingerX = 0;
  private savedFingerY = 0;
  private hasSavedFinger = false;
  /** True while requestPointerLock is in flight (non-blocking). */
  private armingLock = false;
  private armTarget: HTMLElement | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private armFailTimer: any = null;

  private onPointerLockChange = () => {
    if (this.disposed) return;
    if (!document.pointerLockElement && this.locked) {
      // Intentional free-mouse sets freeMouseEscUntil; soft OS steal keeps wantLock.
      const intentional =
        performance.now() < this.freeMouseEscUntil;
      void this.onUnlocked({ keepWant: !intentional });
    }
  };

  constructor(options: AimControllerOptions) {
    this.binding = options.binding;
    this.videoWidth = options.videoWidth;
    this.videoHeight = options.videoHeight;
    this.getLockTarget = options.getLockTarget;
    this.onLockChange = options.onLockChange;
    this.onWantLockChange = options.onWantLockChange;
    this.injectTouch = options.injectTouch;
    this.injectTouchForce = options.injectTouchForce ?? options.injectTouch;
    this.injectTouchFire = options.injectTouchFire;
    this.injectTouchBatch = options.injectTouchBatch;
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    // Esc-only camera: start in free-mouse (phone touch). Esc arms pointer lock.
    this.setWantLock(false);
  }

  /** Snapshot for engine hardStop force-Up (coords while finger was down). */
  snapshotFinger(): { down: boolean; x: number; y: number } {
    return {
      down: this.fingerDown,
      x: this.fingerX,
      y: this.fingerY,
    };
  }

  get isLocked(): boolean {
    return this.locked;
  }

  /** Play still wants camera after soft unlock (Alt-Tab / OS steal). */
  get wantsLock(): boolean {
    return this.wantLock;
  }

  /** Camera trigger off — free cursor for touch / wheel on the phone UI. */
  get isFreeMouse(): boolean {
    return !this.locked && !this.wantLock;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private setWantLock(value: boolean): void {
    if (this.wantLock === value) return;
    this.wantLock = value;
    this.onWantLockChange?.(value);
  }

  updateBinding(binding: AimBinding): void {
    this.binding = binding;
  }

  updateVideoSize(width: number, height: number): void {
    this.videoWidth = width;
    this.videoHeight = height;
  }

  /**
   * Free-mouse: drop pointer lock and clear wantLock.
   * `silent` skips toast (browser Esc unlock already feels like release).
   */
  async releaseToFreeMouse(options?: { silent?: boolean }): Promise<void> {
    this.freeMouseEscUntil = performance.now() + 600;
    await this.unlock();
    if (!options?.silent) {
      const key = formatAimToggleLabel(this.binding.toggleKey);
      toast.message(`Курсор — клік/скрол · ${key} = знову камера`);
    }
  }

  /** Toggle camera ↔ free cursor via the configured toggleKey. */
  async toggleCameraOrFreeMouse(): Promise<void> {
    if (this.disposed) return;
    if (this.locked) {
      await this.releaseToFreeMouse();
      return;
    }
    // Non-blocking arm — pointerlockchange finishes lock without freezing UI.
    this.requestLock();
  }

  /**
   * Start pointer lock without awaiting IPC / long timeouts (smooth F1 / program).
   * Arms on pointerlockchange; fails quietly with a toast if lock never arrives.
   */
  requestLock(): void {
    if (this.disposed || this.locked || this.armingLock) return;
    this.setWantLock(true);
    const target = this.getLockTarget();
    if (!target) {
      this.setWantLock(false);
      toastLockFail(
        `Немає цілі для камери — ${formatAimToggleLabel(this.binding.toggleKey)} ще раз`,
      );
      return;
    }

    this.armingLock = true;
    this.armTarget = target;
    const gen = this.sessionGen;
    // Spike filter only — short, so look continues almost immediately.
    this.ignoreMoveUntil = performance.now() + LOCK_MOVE_GRACE_MS;

    const finishFail = () => {
      if (this.disposed || gen !== this.sessionGen) return;
      if (this.locked) return;
      this.armingLock = false;
      this.armTarget = null;
      this.setWantLock(false);
      toastLockFail(
        `Не вдалося захопити камеру — ${formatAimToggleLabel(this.binding.toggleKey)} ще раз`,
      );
    };

    const onChange = () => {
      if (this.disposed || gen !== this.sessionGen) {
        cleanup();
        return;
      }
      if (document.pointerLockElement) {
        cleanup();
        this.finishArmLock(target);
      }
    };
    const onError = () => {
      cleanup();
      finishFail();
    };
    const cleanup = () => {
      document.removeEventListener("pointerlockchange", onChange);
      document.removeEventListener("pointerlockerror", onError);
      if (this.armFailTimer !== null) {
        clearTimeout(this.armFailTimer);
        this.armFailTimer = null;
      }
    };

    document.addEventListener("pointerlockchange", onChange);
    document.addEventListener("pointerlockerror", onError);
    this.armFailTimer = window.setTimeout(finishFail, 120);

    try {
      target.focus?.();
      const result = target.requestPointerLock();
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch(() => {
          cleanup();
          finishFail();
        });
      }
    } catch {
      cleanup();
      finishFail();
      return;
    }

    if (document.pointerLockElement) {
      cleanup();
      this.finishArmLock(target);
    }
  }

  private finishArmLock(target: HTMLElement): void {
    if (this.disposed || this.locked) {
      this.armingLock = false;
      this.armTarget = null;
      return;
    }
    this.armingLock = false;
    this.armTarget = null;
    this.lockElement = target;
    const start = this.resumeFingerPose();
    this.fingerX = start.x;
    this.fingerY = start.y;
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.smoothDx = 0;
    this.smoothDy = 0;
    this.accumulatedMove = 0;
    this.fingerDown = false;
    this.locked = true;
    this.setWantLock(true);
    this.onLockChange?.(true);
    this.recentMoveAbs = 0;
    this.ignoreMoveUntil = performance.now() + LOCK_MOVE_GRACE_MS;
    document.addEventListener("mousemove", this.onMouseMove);
  }

  /** Prefer last finger pose inside sector; else sector center. */
  private resumeFingerPose(): { x: number; y: number } {
    const bounds = this.sectorBounds();
    if (this.hasSavedFinger) {
      return {
        x: Math.min(bounds.maxX, Math.max(bounds.minX, this.savedFingerX)),
        y: Math.min(bounds.maxY, Math.max(bounds.minY, this.savedFingerY)),
      };
    }
    return this.sectorCenter();
  }

  /** Soft unlock (Alt-Tab / OS steal): keep wantLock so F1 re-acquires once. */
  async suspend(): Promise<void> {
    if (this.disposed) return;
    this.cancelArming();
    await this.onUnlocked({ keepWant: true });
    if (document.pointerLockElement) {
      document.exitPointerLock();
    }
  }

  async unlock(): Promise<void> {
    if (this.disposed) return;
    this.cancelArming();
    this.setWantLock(false);
    this.detachReacquire();
    // Unlock locally first so React freeMouse flips immediately (no freeze).
    await this.onUnlocked({ keepWant: false });
    if (document.pointerLockElement) {
      document.exitPointerLock();
    }
  }

  private cancelArming(): void {
    this.armingLock = false;
    this.armTarget = null;
    if (this.armFailTimer !== null) {
      clearTimeout(this.armFailTimer);
      this.armFailTimer = null;
    }
  }

  /**
   * Synchronous hard teardown for leaving play mode.
   * Exits pointer lock, aborts flushes, and releases the virtual aim finger.
   * Must be called before nulling the controller from KeymapEngine.
   */
  hardStop(): void {
    this.sessionGen += 1;
    this.cancelArming();
    this.setWantLock(false);
    this.detachReacquire();
    this.detachInput();

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.smoothDx = 0;
    this.smoothDy = 0;
    this.accumulatedMove = 0;
    this.pendingBatches = [];
    this.coalescedMove = null;
    this.drainScheduled = false;

    if (document.pointerLockElement) {
      document.exitPointerLock();
    }

    const wasLocked = this.locked;
    this.locked = false;
    this.lockElement = null;
    if (wasLocked) {
      this.onLockChange?.(false);
    }

    if (this.fingerDown) {
      const x = this.fingerX;
      const y = this.fingerY;
      this.fingerDown = false;
      // Must use force path — engine may already have active=false.
      void this.injectTouchForce({
        action: AndroidMotionEventAction.Up,
        pointerId: POINTER_IDS.aim,
        pointerX: x,
        pointerY: y,
        pressure: 0,
        buttons: 0,
      }).catch(() => {
        /* ignore teardown inject errors */
      });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.hardStop();
    this.disposed = true;
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
  }

  private attachReacquire(): void {
    // Click reclaim removed — camera is Esc-only.
    this.reacquireAttached = false;
  }

  private detachReacquire(): void {
    this.reacquireAttached = false;
  }

  private detachInput(): void {
    document.removeEventListener("mousemove", this.onMouseMove);
  }

  private clearInjectQueue(): void {
    this.pendingBatches = [];
    this.coalescedMove = null;
  }

  private enqueueBatch(messages: AimInjectParams[]): void {
    if (this.disposed || messages.length === 0) return;
    // Batch owns motion for this tick — drop stale coalesced Move.
    this.coalescedMove = null;
    this.pendingBatches.push(messages);
    this.scheduleDrain();
  }

  private enqueueMove(params: AimInjectParams): void {
    if (this.disposed) return;
    this.coalescedMove = params;
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      this.drainInjectQueue();
    });
  }

  private drainInjectQueue(): void {
    if (this.disposed) {
      this.clearInjectQueue();
      return;
    }
    const gen = this.sessionGen;
    while (this.pendingBatches.length > 0) {
      if (gen !== this.sessionGen) {
        this.clearInjectQueue();
        return;
      }
      const batch = this.pendingBatches.shift()!;
      this.injectTouchBatch(batch);
    }
    if (this.coalescedMove && gen === this.sessionGen) {
      const move = this.coalescedMove;
      this.coalescedMove = null;
      this.injectTouchFire(move);
    }
  }

  private scheduleFlush(): void {
    if (this.disposed || !this.locked || this.rafId !== null) return;
    const gen = this.sessionGen;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.disposed || gen !== this.sessionGen) return;
      this.flushMove();
    });
  }

  private async onUnlocked(options?: { keepWant?: boolean }): Promise<void> {
    const gen = this.sessionGen;
    this.detachInput();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    const wasLocked = this.locked;
    const keepWant = options?.keepWant === true;
    if (!keepWant) {
      this.setWantLock(false);
    }
    this.detachReacquire();
    const escFree = performance.now() < this.freeMouseEscUntil;
    if (wasLocked && !this.disposed && !escFree) {
      const now = Date.now();
      if (now - lastLockLostToastAt > LOCK_LOST_TOAST_MS) {
        lastLockLostToastAt = now;
        toast.message(
          `Камера знята — ${formatAimToggleLabel(this.binding.toggleKey)} щоб увімкнути знову`,
        );
      }
    }

    if (!this.locked) return;
    this.locked = false;
    this.lockElement = null;
    this.onLockChange?.(false);

    this.clearInjectQueue();
    this.pendingDx = 0;
    this.pendingDy = 0;
    this.smoothDx = 0;
    this.smoothDy = 0;
    this.accumulatedMove = 0;
    this.recentMoveAbs = 0;

    // Remember pose so re-lock does not Down at sector center (look snap).
    this.savedFingerX = this.fingerX;
    this.savedFingerY = this.fingerY;
    this.hasSavedFinger =
      this.fingerX !== 0 || this.fingerY !== 0 || this.fingerDown;

    if (this.fingerDown) {
      const x = this.fingerX;
      const y = this.fingerY;
      this.fingerDown = false;
      if (gen === this.sessionGen) {
        // Fire-and-forget — awaiting IPC here froze camera↔cursor transitions.
        this.injectTouchFire({
          action: AndroidMotionEventAction.Up,
          pointerId: POINTER_IDS.aim,
          pointerX: x,
          pointerY: y,
          pressure: 0,
          buttons: 0,
        });
      }
    }
  }

  private sectorCenter(): { x: number; y: number } {
    const rect = sectorRectPixels(
      this.binding.sector,
      this.videoWidth,
      this.videoHeight,
    );
    return {
      x: rect.x + rect.w / 2,
      y: rect.y + rect.h / 2,
    };
  }

  private sectorBounds(): {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } {
    const rect = sectorRectPixels(
      this.binding.sector,
      this.videoWidth,
      this.videoHeight,
    );
    const marginX = rect.w * EDGE_MARGIN;
    const marginY = rect.h * EDGE_MARGIN;
    return {
      minX: rect.x + marginX,
      maxX: rect.x + rect.w - marginX,
      minY: rect.y + marginY,
      maxY: rect.y + rect.h - marginY,
    };
  }

  /** First Down only — queued so flushMove stays sync. */
  private ensureFingerDownQueued(): void {
    if (this.fingerDown || this.disposed) return;
    // Do NOT reset to sector center — requestLock already set resume pose.
    // Resetting here caused look to snap after backpack/program restore.
    this.fingerDown = true;
    this.enqueueBatch([
      {
        action: AndroidMotionEventAction.Down,
        pointerId: POINTER_IDS.aim,
        pointerX: this.fingerX,
        pointerY: this.fingerY,
        pressure: 1,
        buttons: AndroidMotionEventButton.None,
      },
    ]);
  }

  /**
   * Sync path: accumulate EMA; at sector edge enqueue Up→Down recenter
   * (never Move from edge→center — that snaps the camera backward).
   * Never awaits IPC — rAF stays every frame.
   */
  private flushMove(): void {
    if (this.disposed || !this.locked) return;

    this.smoothDx =
      this.smoothDx * (1 - SMOOTH_ALPHA) + this.pendingDx * SMOOTH_ALPHA;
    this.smoothDy =
      this.smoothDy * (1 - SMOOTH_ALPHA) + this.pendingDy * SMOOTH_ALPHA;
    this.pendingDx = 0;
    this.pendingDy = 0;

    let dx = this.smoothDx;
    let dy = this.smoothDy;
    this.smoothDx *= SMOOTH_DECAY;
    this.smoothDy *= SMOOTH_DECAY;
    if (Math.abs(this.smoothDx) < 0.05) this.smoothDx = 0;
    if (Math.abs(this.smoothDy) < 0.05) this.smoothDy = 0;

    // Safety: one contaminated EMA step cannot fling look across the sector.
    const maxStep =
      Math.min(this.videoWidth, this.videoHeight) * MAX_FLUSH_STEP_FRAC;
    const stepMag = Math.hypot(dx, dy);
    if (stepMag > maxStep && maxStep > 0) {
      const scale = maxStep / stepMag;
      dx *= scale;
      dy *= scale;
    }

    if (dx === 0 && dy === 0) return;
    if (this.accumulatedMove < MOVE_START_THRESHOLD) return;

    this.ensureFingerDownQueued();

    const bounds = this.sectorBounds();
    let nextX = this.fingerX + dx;
    let nextY = this.fingerY + dy;

    const wouldClamp =
      nextX < bounds.minX ||
      nextX > bounds.maxX ||
      nextY < bounds.minY ||
      nextY > bounds.maxY;

    if (wouldClamp && this.fingerDown) {
      const edgeX = this.fingerX;
      const edgeY = this.fingerY;
      const center = this.sectorCenter();
      this.fingerX = center.x;
      this.fingerY = center.y;
      nextX = this.fingerX + dx * RECENTER_DELTA_KEEP;
      nextY = this.fingerY + dy * RECENTER_DELTA_KEEP;
      this.fingerX = Math.min(bounds.maxX, Math.max(bounds.minX, nextX));
      this.fingerY = Math.min(bounds.maxY, Math.max(bounds.minY, nextY));

      // Same-tick reset: never teleport with MOVE; Up→Down→Move in one batch IPC.
      this.enqueueBatch([
        {
          action: AndroidMotionEventAction.Up,
          pointerId: POINTER_IDS.aim,
          pointerX: edgeX,
          pointerY: edgeY,
          pressure: 0,
          buttons: 0,
        },
        {
          action: AndroidMotionEventAction.Down,
          pointerId: POINTER_IDS.aim,
          pointerX: center.x,
          pointerY: center.y,
          pressure: 1,
          buttons: AndroidMotionEventButton.None,
        },
        {
          action: AndroidMotionEventAction.Move,
          pointerId: POINTER_IDS.aim,
          pointerX: this.fingerX,
          pointerY: this.fingerY,
          pressure: 1,
          buttons: AndroidMotionEventButton.None,
        },
      ]);
      this.fingerDown = true;
    } else {
      this.fingerX = Math.min(bounds.maxX, Math.max(bounds.minX, nextX));
      this.fingerY = Math.min(bounds.maxY, Math.max(bounds.minY, nextY));
      if (!this.fingerDown) return;
      this.enqueueMove({
        action: AndroidMotionEventAction.Move,
        pointerId: POINTER_IDS.aim,
        pointerX: this.fingerX,
        pointerY: this.fingerY,
        pressure: 1,
        buttons: AndroidMotionEventButton.None,
      });
    }

    if (this.smoothDx !== 0 || this.smoothDy !== 0) {
      this.scheduleFlush();
    }
  }
}
