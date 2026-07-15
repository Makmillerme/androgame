"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeft,
  Maximize2,
  Minimize2,
  Pencil,
  Settings,
  Smartphone,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { VideoCanvas } from "@/components/stream/video-canvas";
import { SettingsDialog } from "@/components/session/settings-dialog";
import { KeymapRuntime } from "@/components/keymap/keymap-runtime";
import { KeymapOverlay } from "@/components/keymap/keymap-overlay";
import { KeymapEditor } from "@/components/keymap/keymap-editor";
import type {
  KeymapBinding,
  KeymapStore,
  StreamSettings,
  StreamStats,
} from "@/types/androgame";
import {
  formatKeyLabel,
  getActiveProfile,
  loadStore,
  resolveAimToggleKey,
  saveStore,
  upsertProfile,
} from "@/lib/keymap/storage";
import { disposeRegisteredKeymapEngine } from "@/lib/keymap/engine";
import {
  codecLabel,
  getConnectionQuality,
} from "@/lib/stats/stream-stats";

type KeymapMode = "off" | "play" | "edit";

const KEYMAP_HUD_STORAGE_KEY = "androgame.keymapHudVisible";

/** Play-mode keymap HUD: default off (immersive). Edit always shows markers. */
function loadKeymapHudVisible(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(KEYMAP_HUD_STORAGE_KEY);
    if (raw === null) return false;
    return raw === "true";
  } catch {
    return false;
  }
}

interface SessionViewProps {
  serial: string;
  deviceName: string;
}

function qualityColor(quality: ReturnType<typeof getConnectionQuality>) {
  switch (quality) {
    case "good":
      return "bg-emerald-500";
    case "fair":
      return "bg-amber-500";
    case "poor":
      return "bg-red-500";
  }
}

export function SessionView({ serial, deviceName }: SessionViewProps) {
  const router = useRouter();
  const videoHostRef = useRef<HTMLDivElement>(null);
  const videoLockRef = useRef<HTMLDivElement | null>(null);
  const requestAimLockRef = useRef<(() => void) | null>(null);
  const requestAimUnlockRef = useRef<(() => void) | null>(null);
  const hardStopRef = useRef<(() => void) | null>(null);
  /** Keep last frame size across settings reconnect so KeymapRuntime is not unmounted. */
  const lastVideoDimsRef = useRef({ width: 0, height: 0 });

  const [stats, setStats] = useState<StreamStats | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [streamGeneration, setStreamGeneration] = useState(0);
  const [configured, setConfigured] = useState<StreamSettings | null>(null);

  const [keymapMode, setKeymapMode] = useState<KeymapMode>("off");
  const [keymapStore, setKeymapStore] = useState<KeymapStore>(() => loadStore());
  const [editorOpen, setEditorOpen] = useState(false);
  const [selectedBindingId, setSelectedBindingId] = useState<string | null>(
    null,
  );
  const [aimLocked, setAimLocked] = useState(false);
  /** true while camera trigger is "armed" (including waiting for first lock). */
  const [aimWantsLock, setAimWantsLock] = useState(false);
  const [programActiveIds, setProgramActiveIds] = useState<string[]>([]);
  const [programCameraPaused, setProgramCameraPaused] = useState(false);
  /** Last tap/hold parent id — which aux markers show in play HUD. */
  const [parentContextId, setParentContextId] = useState<string | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [screenPowerOff, setScreenPowerOff] = useState(false);
  const [screenPowerBusy, setScreenPowerBusy] = useState(false);
  const [keymapHudVisible, setKeymapHudVisible] = useState(loadKeymapHudVisible);

  const activeProfile = useMemo(
    () => getActiveProfile(keymapStore),
    [keymapStore],
  );

  const loadConfigured = useCallback(async () => {
    if (!window.androgame) return;
    const settings = await window.androgame.settings.get();
    setConfigured(settings);
  }, []);

  const toggleScreenPower = useCallback(async () => {
    if (!window.androgame?.control.setScreenPower) {
      toast.message("Перезапустіть AndroGame (старий preload)");
      return;
    }
    setScreenPowerBusy(true);
    try {
      const next = !screenPowerOff;
      const result = await window.androgame.control.setScreenPower(next);
      setScreenPowerOff(result.screenPowerOff);
      toast.message(
        result.screenPowerOff
          ? "Екран телефону вимкнено (стрім іде далі)"
          : "Екран телефону увімкнено",
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "Не вдалося змінити живлення екрана",
      );
    } finally {
      setScreenPowerBusy(false);
    }
  }, [screenPowerOff]);

  useEffect(() => {
    void loadConfigured();
  }, [loadConfigured]);

  useEffect(() => {
    if (!window.androgame?.control.getScreenPowerOff) return;
    void window.androgame.control.getScreenPowerOff().then((off) => {
      setScreenPowerOff(off);
    });
  }, [streamGeneration]);

  // Purge leaked keymap listeners on mount (HMR) so off-mode touch/keyboard work.
  useEffect(() => {
    disposeRegisteredKeymapEngine();
  }, []);

  useEffect(() => {
    if (keymapMode !== "play") {
      disposeRegisteredKeymapEngine();
    }
  }, [keymapMode]);

  const handleDisconnect = useCallback(async () => {
    await window.androgame.session.disconnect();
    router.push("/");
  }, [router]);

  const quality = stats ? getConnectionQuality(stats) : "fair";

  useEffect(() => {
    if (stats && stats.width > 0 && stats.height > 0) {
      lastVideoDimsRef.current = {
        width: stats.width,
        height: stats.height,
      };
    }
  }, [stats?.width, stats?.height]);

  const videoDims = useMemo(() => {
    const width = stats?.width || lastVideoDimsRef.current.width;
    const height = stats?.height || lastVideoDimsRef.current.height;
    return { width, height };
  }, [stats?.width, stats?.height]);

  // After settings reconnect: do NOT blind requestPointerLock (needs user gesture).
  // Toast in onApplied asks the user to click the video to re-lock aim.

  // Safety net: never leave the browser stuck in pointer lock outside active
  // play. A leaked lock (HMR / race) hides the cursor and swallows clicks,
  // making mouse + keyboard feel completely dead.
  useEffect(() => {
    if (keymapMode !== "play" && document.pointerLockElement) {
      document.exitPointerLock();
    }
  }, [keymapMode]);

  const keymapPlay = keymapMode === "play" && !!activeProfile;
  const aimBinding = activeProfile?.bindings.find((b) => b.type === "aim");
  const hasAimBinding = !!aimBinding;
  const cameraToggleLabel = formatKeyLabel(
    resolveAimToggleKey(aimBinding ?? null),
  );
  /** Free mouse when camera is off or a program mode paused it. */
  const freeMouse =
    keymapPlay &&
    (programCameraPaused ||
      !hasAimBinding ||
      (!aimLocked && !aimWantsLock));
  const keymapEdit = keymapMode === "edit";
  const showChrome = !fullscreen;
  // Edit: markers always on (constructor). Play: F3 toggles visual only — runtime keeps injecting.
  const showOverlay =
    !!activeProfile &&
    videoDims.width > 0 &&
    (keymapEdit || (keymapPlay && keymapHudVisible));

  const toggleFullscreen = useCallback(async () => {
    if (!window.androgame?.window?.setFullscreen) {
      toast.error("Перезапустіть AndroGame (preload out of date)");
      return;
    }
    const next = !fullscreen;
    await window.androgame.window.setFullscreen(next);
    setFullscreen(next);
  }, [fullscreen]);

  const toggleKeymapHud = useCallback(() => {
    setKeymapHudVisible((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(
          KEYMAP_HUD_STORAGE_KEY,
          next ? "true" : "false",
        );
      } catch {
        /* ignore quota */
      }
      toast.message(next ? "HUD кеймапу увімкнено (F3)" : "HUD кеймапу вимкнено (F3)");
      return next;
    });
  }, []);

  const leaveEditMode = useCallback(() => {
    setEditorOpen(false);
    setSelectedBindingId(null);
    setAimLocked(false);
  }, []);

  /**
   * Sync stop of play injects + pointer lock before mode leaves `play`.
   * Must run before setKeymapMode so aim cannot keep flushing after unmount race.
   */
  const deactivatePlay = useCallback(() => {
    // hardStop detaches listeners + exits pointer lock; do not also call unlock
    // (unlock used to be wired to hardStop and double-killed the engine).
    hardStopRef.current?.();
    setAimLocked(false);
    setAimWantsLock(false);
    setProgramActiveIds([]);
    setProgramCameraPaused(false);
    setParentContextId(null);
  }, []);

  /**
   * Mode matrix (source of truth: keymapMode):
   * - off:  native VideoCanvas touch+keyboard; no Runtime
   * - edit: F4; overlay editable + native touch; no Runtime / no aim
   * - play: F2; Runtime only (no native pointer — avoids dual Finger+keymap);
   *         camera via aim toggleKey (default F1)
   */
  /** F4: toggle edit mode (off ↔ edit). Only way to enter/leave edit. */
  const toggleEditMode = useCallback(() => {
    setKeymapMode((prev) => {
      if (prev === "edit") {
        leaveEditMode();
        return "off";
      }
      if (prev === "play") {
        deactivatePlay();
      }
      setEditorOpen(false);
      return "edit";
    });
  }, [leaveEditMode, deactivatePlay]);

  /** F2: toggle play (off ↔ play). Not available while editing. */
  const togglePlay = useCallback(() => {
    setKeymapMode((prev) => {
      if (prev === "edit") {
        toast.info("F4 — вийти з редагування перед запуском keymap (F2)");
        return "edit";
      }
      if (prev === "play") {
        deactivatePlay();
        return "off";
      }
      if (!activeProfile) {
        toast.error("F4 — створіть профіль keymap у режимі редагування");
        return "off";
      }
      return "play";
    });
  }, [activeProfile, deactivatePlay]);

  /** Pencil — toggle tools panel (only visible in edit mode). */
  const toggleEditorPanel = useCallback(() => {
    setEditorOpen((open) => !open);
  }, []);

  useEffect(() => {
    if (!window.androgame?.window) return;
    void window.androgame.window.getFullscreen().then(setFullscreen);
    return window.androgame.window.onFullscreenChanged(setFullscreen);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code === "F4") {
        event.preventDefault();
        event.stopPropagation();
        toggleEditMode();
        return;
      }
      if (event.code === "F2") {
        event.preventDefault();
        event.stopPropagation();
        togglePlay();
        return;
      }
      if (event.code === "F3") {
        event.preventDefault();
        event.stopPropagation();
        toggleKeymapHud();
        return;
      }
      if (event.code === "F11") {
        event.preventDefault();
        event.stopPropagation();
        void toggleFullscreen();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [toggleEditMode, togglePlay, toggleKeymapHud, toggleFullscreen]);

  const handleBindingMove = useCallback((id: string, x: number, y: number) => {
    setKeymapStore((prev) => {
      const profile = getActiveProfile(prev);
      if (!profile) return prev;

      const isExtend = id.endsWith("::extend");
      const isProgramOn = id.endsWith("::program-on");
      const isProgramOff = id.endsWith("::program-off");
      const bindingId = isExtend
        ? id.slice(0, -"::extend".length)
        : isProgramOn
          ? id.slice(0, -"::program-on".length)
          : isProgramOff
            ? id.slice(0, -"::program-off".length)
            : id;

      const bindings = profile.bindings.map((b): KeymapBinding => {
        if (b.id !== bindingId) return b;
        if (isExtend && b.type === "joystick" && b.extend) {
          return {
            ...b,
            extend: { ...b.extend, targetX: x, targetY: y },
          };
        }
        if (b.type === "aim") {
          return {
            ...b,
            sector: { ...b.sector, x, y },
          };
        }
        if (b.type === "program") {
          if (isProgramOn) {
            return { ...b, onX: x, onY: y };
          }
          if (isProgramOff) {
            return { ...b, offX: x, offY: y };
          }
          return b;
        }
        if (b.type === "wheel") return b;
        return { ...b, x, y };
      });
      const next = upsertProfile(prev, { ...profile, bindings });
      saveStore(next);
      return next;
    });
  }, []);

  return (
    <div
      className={cn(
        "flex h-screen flex-col bg-background text-foreground",
        keymapPlay && "select-none",
      )}
    >
      {showChrome && (
        <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void handleDisconnect()}
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>

          <div className="min-w-0 max-w-[10rem] shrink sm:max-w-[12rem]">
            <p className="text-xs text-muted-foreground leading-none">Session</p>
            <h1 className="truncate text-sm font-semibold leading-tight">
              {deviceName}
            </h1>
          </div>

          <div className="hidden min-w-0 flex-1 items-center justify-center gap-1.5 overflow-x-auto overflow-y-hidden flex-nowrap [-ms-overflow-style:none] [scrollbar-width:none] md:flex [&::-webkit-scrollbar]:hidden">
            {stats ? (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                      {stats.width}x{stats.height}
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>Роздільність відеопотоку</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">{codecLabel(stats.codec)}</Badge>
                  </TooltipTrigger>
                  <TooltipContent>Кодек</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                      {stats.fps}
                      {configured ? `/${configured.maxFps}` : ""} FPS
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Фактичний FPS рендеру / ліміт у налаштуваннях (maxFps scrcpy)
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">{stats.bitrateMbps} Mbps</Badge>
                  </TooltipTrigger>
                  <TooltipContent>Виміряний бітрейт (1с вікно)</TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">drop {stats.droppedFrames}</Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Пропущені кадри декодера за інтервал
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                      pipe {stats.pipelineLatencyMs} ms
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Software pipeline: main stamp → renderer (не glass-to-glass)
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                      jit {stats.ptsJitterMs} ms
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    PTS jitter (проксі стабільності транспорту/кодеку)
                  </TooltipContent>
                </Tooltip>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
                      dec {stats.decodeMs} ms
                    </Badge>
                  </TooltipTrigger>
                  <TooltipContent>
                    Оцінка receive→present (декод/відрисовка)
                  </TooltipContent>
                </Tooltip>
              </>
            ) : (
              <Badge variant="outline">Збір метрик...</Badge>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  className={`h-2.5 w-2.5 rounded-full ${qualityColor(quality)}`}
                  aria-label="Якість з'єднання"
                />
              </TooltipTrigger>
              <TooltipContent>
                Якість:{" "}
                {quality === "good"
                  ? "добра"
                  : quality === "fair"
                    ? "середня"
                    : "погана"}
              </TooltipContent>
            </Tooltip>

            {keymapEdit && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant={editorOpen ? "default" : "outline"}
                    size="icon"
                    onClick={toggleEditorPanel}
                    aria-label="Панель keymap"
                    aria-pressed={editorOpen}
                  >
                    <Pencil className="h-5 w-5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {editorOpen
                    ? "Закрити панель інструментів"
                    : "Відкрити панель інструментів"}
                </TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant={screenPowerOff ? "default" : "outline"}
                  size="icon"
                  disabled={screenPowerBusy}
                  onClick={() => void toggleScreenPower()}
                  aria-label={
                    screenPowerOff
                      ? "Увімкнути екран телефону"
                      : "Вимкнути екран телефону"
                  }
                  aria-pressed={screenPowerOff}
                >
                  <Smartphone className="h-5 w-5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {screenPowerOff
                  ? "Екран телефону OFF — натисніть щоб увімкнути"
                  : "Вимкнути екран телефону (менше тепла/батареї)"}
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => void toggleFullscreen()}
                  aria-label={fullscreen ? "Вийти з повного екрана" : "Повний екран"}
                >
                  {fullscreen ? (
                    <Minimize2 className="h-5 w-5" />
                  ) : (
                    <Maximize2 className="h-5 w-5" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent>F11 — повний екран (лише стрім)</TooltipContent>
            </Tooltip>

            <Button
              variant="outline"
              size="icon"
              onClick={() => setSettingsOpen(true)}
              aria-label="Налаштування"
            >
              <Settings className="h-5 w-5" />
            </Button>
          </div>
        </header>
      )}

      {showChrome && stats && (
        <div className="flex h-9 shrink-0 items-center gap-1.5 overflow-x-auto overflow-y-hidden flex-nowrap border-b px-4 [-ms-overflow-style:none] [scrollbar-width:none] md:hidden [&::-webkit-scrollbar]:hidden">
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">
            {stats.width}x{stats.height}
          </Badge>
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">{stats.fps} FPS</Badge>
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">{stats.bitrateMbps} Mbps</Badge>
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">pipe {stats.pipelineLatencyMs}</Badge>
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">jit {stats.ptsJitterMs}</Badge>
          <Badge variant="secondary" className="shrink-0 whitespace-nowrap">dec {stats.decodeMs}</Badge>
        </div>
      )}

      <main ref={videoHostRef} className="relative min-h-0 flex-1 bg-black">
        <VideoCanvas
          className="h-full"
          onStats={setStats}
          keyboardEnabled={keymapMode !== "play"}
          pointerEnabled={
            keymapMode === "off" || keymapMode === "edit" || freeMouse
          }
          knownWidth={videoDims.width}
          knownHeight={videoDims.height}
          wheelInvertY={!!configured?.wheelInvertY}
          lockContainerRef={videoLockRef}
        />

        {showOverlay && activeProfile && (
          <KeymapOverlay
            bindings={activeProfile.bindings}
            videoWidth={videoDims.width}
            videoHeight={videoDims.height}
            editMode={keymapEdit}
            selectedId={selectedBindingId}
            programActiveIds={programActiveIds}
            parentContextId={parentContextId}
            onMove={handleBindingMove}
          />
        )}

        {keymapPlay && activeProfile && videoDims.width > 0 && videoDims.height > 0 && (
          <KeymapRuntime
            key={`${activeProfile.id}-g${streamGeneration}`}
            profile={activeProfile}
            videoWidth={videoDims.width}
            videoHeight={videoDims.height}
            wheelInvertY={!!configured?.wheelInvertY}
            enabled
            autoAimLock={false}
            getLockTarget={() =>
              // Prefer host (same box KeymapOverlay letterboxes into) so wheel
              // hit-tests match the purple zone the user sees.
              videoHostRef.current ?? videoLockRef.current
            }
            onAimLockChange={setAimLocked}
            onAimWantLockChange={setAimWantsLock}
            onProgramActiveChange={setProgramActiveIds}
            onProgramCameraPauseChange={setProgramCameraPaused}
            onParentContextChange={setParentContextId}
            requestAimLockRef={requestAimLockRef}
            requestAimUnlockRef={requestAimUnlockRef}
            hardStopRef={hardStopRef}
          />
        )}

        {showChrome && keymapPlay && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-md bg-emerald-600/90 px-3 py-1.5 text-xs text-white">
            PLAY — F2 вимкнути · F3 тригери{" "}
            {keymapHudVisible ? "ON" : "OFF"} · F11
            {hasAimBinding
              ? aimLocked
                ? ` · камера ON · ${cameraToggleLabel} = курсор`
                : ` · курсор · ${cameraToggleLabel} = камера`
              : null}
          </div>
        )}

        {showChrome && keymapEdit && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-md bg-violet-600/90 px-3 py-1.5 text-xs text-white">
            EDIT — клік по екрану працює · F4 вихід · F3 HUD
            {!editorOpen ? " · Pencil — панель" : " · Pencil — закрити панель"}
          </div>
        )}

        {showChrome && !keymapPlay && !keymapEdit && (
          <div className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-md bg-black/70 px-3 py-1.5 text-xs text-white">
            Клік = дотик · F4 edit · F2 play · F3 HUD · F11 fullscreen
          </div>
        )}
      </main>

      <KeymapEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        store={keymapStore}
        onStoreChange={setKeymapStore}
        selectedId={selectedBindingId}
        onSelect={setSelectedBindingId}
      />

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        serial={serial}
        stats={stats}
        onApplied={({ restarted }) => {
          void loadConfigured();
          // VideoCanvas stays mounted — it rebinds via video-end/metadata.
          // Remount KeymapRuntime only after a real scrcpy restart.
          if (!restarted) return;
          setStreamGeneration((value) => value + 1);
          if (keymapMode === "play") {
            toast.message(
              `Потік оновлено — ${cameraToggleLabel} щоб увімкнути камеру знову`,
            );
          }
        }}
      />
    </div>
  );
}
