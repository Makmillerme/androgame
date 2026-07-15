import type {
  AimBinding,
  AuxBinding,
  JoystickBinding,
  KeymapBinding,
  KeymapProfile,
  KeymapRect,
  KeymapStore,
  ProgramBinding,
  TapBinding,
  WheelBinding,
} from "@/types/androgame";

const STORAGE_KEY = "androgame:keymap:v2";

export const POINTER_IDS = {
  joystick: 10n,
  aim: 11n,
  wheel: 12n,
  tapBase: 20n,
} as const;

/** Preferred camera sector after user places it (right half). */
export const DEFAULT_AIM_SECTOR: KeymapRect = {
  x: 0.5,
  y: 0,
  w: 0.5,
  h: 1,
};

/** New aim bindings spawn centered so the user can drag them into place. */
export const CENTER_AIM_SECTOR: KeymapRect = {
  x: 0.25,
  y: 0.25,
  w: 0.5,
  h: 0.5,
};

export const CENTER_SPAWN = { x: 0.5, y: 0.5 } as const;

function emptyStore(): KeymapStore {
  return {
    version: 2,
    activeProfileId: null,
    profiles: [],
  };
}

export function loadStore(): KeymapStore {
  if (typeof window === "undefined") return emptyStore();
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return emptyStore();
  try {
    const parsed = JSON.parse(raw) as KeymapStore;
    if (parsed?.version !== 2 || !Array.isArray(parsed.profiles)) {
      return emptyStore();
    }
    // Migrate wheel geometry + aim releaseKey → toggleKey.
    parsed.profiles = parsed.profiles.map((profile) => ({
      ...profile,
      bindings: profile.bindings
        .filter((b) => b.type !== "wheel")
        .map((b) => {
          if (b.type === "aim") {
            return normalizeAimBinding(b as unknown as Record<string, unknown>);
          }
          if (b.type === "program") {
            return normalizeProgramBinding(
              b as unknown as Record<string, unknown>,
            );
          }
          if (b.type === "aux") {
            return normalizeAuxBinding(
              b as unknown as Record<string, unknown>,
            );
          }
          return b;
        }),
    }));
    return parsed;
  } catch {
    return emptyStore();
  }
}

export function saveStore(store: KeymapStore): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
}

export function createEmptyProfile(name = "Новий профіль"): KeymapProfile {
  return {
    id: crypto.randomUUID(),
    name,
    bindings: [],
  };
}

export function getActiveProfile(store: KeymapStore): KeymapProfile | null {
  if (!store.activeProfileId) return null;
  return store.profiles.find((p) => p.id === store.activeProfileId) ?? null;
}

export function upsertProfile(
  store: KeymapStore,
  profile: KeymapProfile,
): KeymapStore {
  const index = store.profiles.findIndex((p) => p.id === profile.id);
  const profiles =
    index >= 0
      ? store.profiles.map((p, i) => (i === index ? profile : p))
      : [...store.profiles, profile];
  return { ...store, profiles };
}

export function deleteProfile(store: KeymapStore, profileId: string): KeymapStore {
  const profiles = store.profiles.filter((p) => p.id !== profileId);
  const activeProfileId =
    store.activeProfileId === profileId
      ? (profiles[0]?.id ?? null)
      : store.activeProfileId;
  return { ...store, profiles, activeProfileId };
}

export function setActiveProfile(
  store: KeymapStore,
  profileId: string | null,
): KeymapStore {
  return { ...store, activeProfileId: profileId };
}

export function duplicateProfile(
  store: KeymapStore,
  profileId: string,
): KeymapStore {
  const source = store.profiles.find((p) => p.id === profileId);
  if (!source) return store;
  const copy: KeymapProfile = {
    ...structuredClone(source),
    id: crypto.randomUUID(),
    name: `${source.name} (копія)`,
  };
  return {
    ...store,
    profiles: [...store.profiles, copy],
    activeProfileId: copy.id,
  };
}

export function createTapBinding(
  type: "tap" | "hold" = "tap",
  overrides: Partial<TapBinding> = {},
): TapBinding {
  return {
    id: crypto.randomUUID(),
    type,
    label: type === "hold" ? "Hold" : "Tap",
    key: "",
    x: CENTER_SPAWN.x,
    y: CENTER_SPAWN.y,
    radius: 0.08,
    ...overrides,
  };
}

export function createAuxBinding(
  overrides: Partial<AuxBinding> = {},
): AuxBinding {
  return {
    id: crypto.randomUUID(),
    type: "aux",
    label: "Допоміжна",
    key: "",
    action: "tap",
    x: CENTER_SPAWN.x,
    y: Math.min(1, CENTER_SPAWN.y + 0.08),
    radius: 0.06,
    parentBindingIds: [],
    ...overrides,
  };
}

export function normalizeAuxBinding(raw: Record<string, unknown>): AuxBinding {
  const parentsRaw = raw.parentBindingIds;
  const parentBindingIds = Array.isArray(parentsRaw)
    ? parentsRaw.filter((id): id is string => typeof id === "string")
    : [];
  const action =
    raw.action === "hold" || raw.action === "tap" ? raw.action : "tap";
  return {
    id: typeof raw.id === "string" ? raw.id : crypto.randomUUID(),
    type: "aux",
    label: typeof raw.label === "string" ? raw.label : "Допоміжна",
    key: typeof raw.key === "string" ? raw.key : "",
    action,
    x: typeof raw.x === "number" ? clamp01(raw.x) : CENTER_SPAWN.x,
    y: typeof raw.y === "number" ? clamp01(raw.y) : CENTER_SPAWN.y,
    radius: typeof raw.radius === "number" ? Math.max(0.02, raw.radius) : 0.06,
    parentBindingIds,
  };
}

export function createProgramBinding(
  overrides: Partial<ProgramBinding> = {},
): ProgramBinding {
  return {
    id: crypto.randomUUID(),
    type: "program",
    label: "Режим",
    key: "",
    onX: 0.85,
    onY: 0.2,
    offX: 0.92,
    offY: 0.08,
    radius: 0.06,
    releaseCamera: true,
    blockBindingIds: [],
    ...overrides,
  };
}

export function normalizeProgramBinding(
  raw: Record<string, unknown>,
): ProgramBinding {
  const blockRaw = raw.blockBindingIds;
  const blockBindingIds = Array.isArray(blockRaw)
    ? blockRaw.filter((id): id is string => typeof id === "string")
    : [];
  return {
    id: typeof raw.id === "string" ? raw.id : crypto.randomUUID(),
    type: "program",
    label: typeof raw.label === "string" ? raw.label : "Режим",
    key: typeof raw.key === "string" ? raw.key : "",
    onX: typeof raw.onX === "number" ? clamp01(raw.onX) : 0.85,
    onY: typeof raw.onY === "number" ? clamp01(raw.onY) : 0.2,
    offX: typeof raw.offX === "number" ? clamp01(raw.offX) : 0.92,
    offY: typeof raw.offY === "number" ? clamp01(raw.offY) : 0.08,
    radius: typeof raw.radius === "number" ? Math.max(0.02, raw.radius) : 0.06,
    releaseCamera: raw.releaseCamera !== false,
    blockBindingIds,
  };
}

export function createJoystickBinding(
  overrides: Partial<JoystickBinding> = {},
): JoystickBinding {
  return {
    id: crypto.randomUUID(),
    type: "joystick",
    label: "Move",
    keys: {
      up: "KeyW",
      down: "KeyS",
      left: "KeyA",
      right: "KeyD",
    },
    x: CENTER_SPAWN.x,
    y: CENTER_SPAWN.y,
    radius: 0.1,
    extend: null,
    ...overrides,
  };
}

/** Default camera toggle — must not be Escape (Chromium blocks lock-on). */
export const DEFAULT_AIM_TOGGLE_KEY = "F1";

/** Session hotkeys that must not steal play-mode camera toggle. */
const RESERVED_SESSION_KEYS = new Set([
  "Escape",
  "F2",
  "F3",
  "F4",
  "F11",
]);

export function resolveAimToggleKey(
  binding: Pick<AimBinding, "toggleKey"> | { releaseKey?: string } | null | undefined,
): string {
  const raw =
    binding && "toggleKey" in binding && typeof binding.toggleKey === "string"
      ? binding.toggleKey
      : binding &&
          "releaseKey" in binding &&
          typeof binding.releaseKey === "string"
        ? binding.releaseKey
        : "";
  let code = raw.trim() || DEFAULT_AIM_TOGGLE_KEY;
  // Previous default was F4; F4 is now edit — migrate.
  if (code === "F4") code = DEFAULT_AIM_TOGGLE_KEY;
  if (RESERVED_SESSION_KEYS.has(code)) return DEFAULT_AIM_TOGGLE_KEY;
  return code;
}

export function normalizeAimBinding(
  raw: Record<string, unknown>,
): AimBinding {
  const legacyRelease =
    typeof raw.releaseKey === "string" ? raw.releaseKey : "";
  const toggleRaw =
    typeof raw.toggleKey === "string" ? raw.toggleKey : legacyRelease;
  return {
    id: typeof raw.id === "string" ? raw.id : crypto.randomUUID(),
    type: "aim",
    label: typeof raw.label === "string" ? raw.label : "Camera",
    sector:
      raw.sector && typeof raw.sector === "object"
        ? (raw.sector as AimBinding["sector"])
        : { ...CENTER_AIM_SECTOR },
    radius: typeof raw.radius === "number" ? Math.max(0.02, raw.radius) : 0.06,
    sensitivityX:
      typeof raw.sensitivityX === "number" ? raw.sensitivityX : 1,
    sensitivityY:
      typeof raw.sensitivityY === "number" ? raw.sensitivityY : 1,
    invertY: !!raw.invertY,
    toggleKey: resolveAimToggleKey({ toggleKey: toggleRaw }),
  };
}

export function createAimBinding(
  overrides: Partial<AimBinding> = {},
): AimBinding {
  const { toggleKey: toggleOverride, ...rest } = overrides;
  return {
    id: crypto.randomUUID(),
    type: "aim",
    label: "Camera",
    sector: { ...CENTER_AIM_SECTOR },
    radius: 0.06,
    sensitivityX: 1,
    sensitivityY: 1,
    invertY: false,
    ...rest,
    toggleKey: resolveAimToggleKey({
      toggleKey: toggleOverride ?? DEFAULT_AIM_TOGGLE_KEY,
    }),
  };
}

const WHEEL_MIN_SPAN = 0.04;

/** Migrate legacy { y, length } wheel bindings → { topY, bottomY, hitWidth }. */
export function normalizeWheelBinding(
  raw: Record<string, unknown>,
): WheelBinding {
  const x = typeof raw.x === "number" ? clamp01(raw.x) : 0.75;
  const radius =
    typeof raw.radius === "number" ? Math.max(0.02, raw.radius) : 0.05;
  const sensitivity =
    typeof raw.sensitivity === "number" ? raw.sensitivity : 1;
  const invertY = !!raw.invertY;

  let topY: number;
  let bottomY: number;
  if (typeof raw.topY === "number" && typeof raw.bottomY === "number") {
    topY = clamp01(raw.topY);
    bottomY = clamp01(raw.bottomY);
  } else {
    const y = typeof raw.y === "number" ? raw.y : 0.5;
    const length = typeof raw.length === "number" ? raw.length : 0.12;
    topY = clamp01(y - length);
    bottomY = clamp01(y + length);
  }
  if (bottomY - topY < WHEEL_MIN_SPAN) {
    const mid = (topY + bottomY) / 2;
    topY = clamp01(mid - WHEEL_MIN_SPAN / 2);
    bottomY = clamp01(mid + WHEEL_MIN_SPAN / 2);
  }
  if (topY > bottomY) {
    const tmp = topY;
    topY = bottomY;
    bottomY = tmp;
  }

  const hitWidth =
    typeof raw.hitWidth === "number"
      ? Math.max(0.02, Math.min(0.25, raw.hitWidth))
      : Math.max(0.04, radius);

  return {
    id: typeof raw.id === "string" ? raw.id : crypto.randomUUID(),
    type: "wheel",
    label: typeof raw.label === "string" ? raw.label : "Колесо",
    x,
    topY,
    bottomY,
    hitWidth,
    radius,
    sensitivity,
    invertY,
  };
}

export function createWheelBinding(
  overrides: Partial<WheelBinding> = {},
): WheelBinding {
  return {
    id: crypto.randomUUID(),
    type: "wheel",
    label: "Колесо",
    x: 0.75,
    topY: 0.35,
    bottomY: 0.65,
    hitWidth: 0.06,
    radius: 0.04,
    sensitivity: 1,
    invertY: false,
    ...overrides,
  };
}

/** Opt-in WASD joystick template — never auto-applied. */
export function wasdTemplate(): JoystickBinding {
  return createJoystickBinding({
    label: "WASD",
    keys: {
      up: "KeyW",
      down: "KeyS",
      left: "KeyA",
      right: "KeyD",
    },
    radius: 0.1,
  });
}

export function normalizeKey(event: KeyboardEvent): string {
  return event.code;
}

export function bindingCenterPixels(
  binding: { x: number; y: number; radius?: number },
  width: number,
  height: number,
): { x: number; y: number; radius: number } {
  const radius = (binding.radius ?? 0.08) * Math.min(width, height);
  return {
    x: binding.x * width,
    y: binding.y * height,
    radius,
  };
}

/** Pixel geometry for a wheel binding (vertical swipe range + hover rect). */
export function wheelGeometryPixels(
  wheel: Pick<
    WheelBinding,
    "x" | "topY" | "bottomY" | "hitWidth" | "radius"
  >,
  width: number,
  height: number,
): {
  x: number;
  topY: number;
  bottomY: number;
  midY: number;
  hitHalfW: number;
  radius: number;
} {
  const topY = Math.min(wheel.topY, wheel.bottomY) * height;
  const bottomY = Math.max(wheel.topY, wheel.bottomY) * height;
  return {
    x: wheel.x * width,
    topY,
    bottomY,
    midY: (topY + bottomY) / 2,
    hitHalfW: wheel.hitWidth * width,
    radius: (wheel.radius ?? 0.04) * Math.min(width, height),
  };
}

/** True when video-space point is inside the wheel hover rectangle. */
export function isPointInWheelHitRect(
  pointerX: number,
  pointerY: number,
  wheel: Pick<WheelBinding, "x" | "topY" | "bottomY" | "hitWidth">,
  width: number,
  height: number,
): boolean {
  const g = wheelGeometryPixels(
    { ...wheel, radius: 0.04 },
    width,
    height,
  );
  // Small pad so letterbox/hit rounding does not miss the visible purple zone.
  const pad = 0.012 * Math.min(width, height);
  return (
    pointerX >= g.x - g.hitHalfW - pad &&
    pointerX <= g.x + g.hitHalfW + pad &&
    pointerY >= g.topY - pad &&
    pointerY <= g.bottomY + pad
  );
}

export { WHEEL_MIN_SPAN };

export function sectorRectPixels(
  sector: KeymapRect,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } {
  return {
    x: sector.x * width,
    y: sector.y * height,
    w: sector.w * width,
    h: sector.h * height,
  };
}

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** MouseEvent.button → token stored in TapBinding.key (e.g. Mouse0 = LMB). */
export function mouseButtonToken(button: number): string {
  return `Mouse${button}`;
}

export function isMouseToken(key: string): boolean {
  return /^Mouse\d+$/.test(key);
}

export function formatKeyLabel(code: string): string {
  if (!code) return "—";
  if (code === "Mouse0") return "ЛКМ";
  if (code === "Mouse1") return "СКМ";
  if (code === "Mouse2") return "ПКМ";
  if (code === "Mouse3") return "Бічна 1";
  if (code === "Mouse4") return "Бічна 2";
  if (isMouseToken(code)) return code.replace("Mouse", "М");
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  if (code === "Space") return "Space";
  if (code === "Escape") return "Esc";
  return code;
}

/** @deprecated Prefer loadStore + getActiveProfile */
export function loadKeymapProfile(profileId: string): KeymapProfile | null {
  const store = loadStore();
  return store.profiles.find((p) => p.id === profileId) ?? null;
}

/** @deprecated Prefer upsertProfile + saveStore */
export function saveKeymapProfile(
  _profileId: string,
  profile: KeymapProfile,
): void {
  const store = upsertProfile(loadStore(), profile);
  saveStore(store);
}

/** @deprecated Empty by default — use createEmptyProfile */
export function createDefaultProfile(): KeymapProfile {
  return createEmptyProfile("Default");
}

/** @deprecated Use bindingCenterPixels / wheelGeometryPixels */
export function zoneCenterPixels(
  zone: KeymapBinding,
  width: number,
  height: number,
): { x: number; y: number; radius: number } {
  if (zone.type === "aim") {
    const rect = sectorRectPixels(zone.sector, width, height);
    return {
      x: rect.x + rect.w / 2,
      y: rect.y + rect.h / 2,
      radius: Math.min(rect.w, rect.h) / 2,
    };
  }
  if (zone.type === "wheel") {
    const g = wheelGeometryPixels(zone, width, height);
    return { x: g.x, y: g.midY, radius: g.radius };
  }
  if (zone.type === "program") {
    const radius = (zone.radius ?? 0.06) * Math.min(width, height);
    return {
      x: zone.onX * width,
      y: zone.onY * height,
      radius,
    };
  }
  return bindingCenterPixels(zone, width, height);
}
