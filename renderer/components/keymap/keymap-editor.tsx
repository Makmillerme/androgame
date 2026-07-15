"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Copy,
  Crosshair,
  Gamepad2,
  Link2,
  Plus,
  ToggleLeft,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  AimBinding,
  AuxBinding,
  JoystickBinding,
  JoystickExtend,
  KeymapBinding,
  KeymapProfile,
  KeymapStore,
  ProgramBinding,
  TapBinding,
} from "@/types/androgame";
import {
  CENTER_AIM_SECTOR,
  createAimBinding,
  createAuxBinding,
  createProgramBinding,
  createEmptyProfile,
  createJoystickBinding,
  createTapBinding,
  DEFAULT_AIM_SECTOR,
  deleteProfile,
  duplicateProfile,
  formatKeyLabel,
  getActiveProfile,
  isMouseToken,
  loadStore,
  mouseButtonToken,
  saveStore,
  setActiveProfile,
  upsertProfile,
  wasdTemplate,
} from "@/lib/keymap/storage";

interface KeymapEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  store: KeymapStore;
  onStoreChange: (store: KeymapStore) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

function KeyCaptureButton({
  value,
  onChange,
}: {
  value: string;
  onChange: (code: string) => void;
}) {
  const [listening, setListening] = useState(false);

  useEffect(() => {
    if (!listening) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      onChange(event.code);
      setListening(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [listening, onChange]);

  return (
    <Button
      type="button"
      variant={listening ? "default" : "outline"}
      className="w-full justify-between"
      onClick={() => setListening(true)}
    >
      <span>{listening ? "Натисніть клавішу..." : formatKeyLabel(value)}</span>
      <span className="text-xs text-muted-foreground">{value || "none"}</span>
    </Button>
  );
}

function MouseCaptureButton({
  value,
  onChange,
}: {
  value: string;
  onChange: (code: string) => void;
}) {
  const [listening, setListening] = useState(false);

  useEffect(() => {
    if (!listening) return;
    // Skip the click that started listening (same event loop tick).
    let armed = false;
    const armId = window.setTimeout(() => {
      armed = true;
    }, 0);

    const onMouseDown = (event: MouseEvent) => {
      if (!armed) return;
      event.preventDefault();
      event.stopPropagation();
      onChange(mouseButtonToken(event.button));
      setListening(false);
    };
    window.addEventListener("mousedown", onMouseDown, true);
    return () => {
      window.clearTimeout(armId);
      window.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [listening, onChange]);

  return (
    <Button
      type="button"
      variant={listening ? "default" : "outline"}
      className="w-full justify-between"
      onClick={() => setListening(true)}
    >
      <span>
        {listening ? "Натисніть кнопку миші..." : formatKeyLabel(value)}
      </span>
      <span className="text-xs text-muted-foreground">{value || "none"}</span>
    </Button>
  );
}

export function KeymapEditor({
  open,
  onOpenChange,
  store,
  onStoreChange,
  selectedId,
  onSelect,
}: KeymapEditorProps) {
  const profile = getActiveProfile(store);

  const updateProfile = useCallback(
    (next: KeymapProfile) => {
      const updated = upsertProfile(store, next);
      saveStore(updated);
      onStoreChange(updated);
    },
    [store, onStoreChange],
  );

  const updateBinding = useCallback(
    (binding: KeymapBinding) => {
      if (!profile) return;
      updateProfile({
        ...profile,
        bindings: profile.bindings.map((b) =>
          b.id === binding.id ? binding : b,
        ),
      });
    },
    [profile, updateProfile],
  );

    const removeBinding = useCallback(
    (id: string) => {
      if (!profile) return;
      updateProfile({
        ...profile,
        bindings: profile.bindings.filter((b) => b.id !== id),
      });
      if (selectedId === id) onSelect(null);
    },
    [profile, updateProfile, selectedId, onSelect],
  );

  const ensureProfile = useCallback((): KeymapProfile => {
    if (profile) return profile;
    const created = createEmptyProfile("Профіль 1");
    const next = setActiveProfile(upsertProfile(store, created), created.id);
    saveStore(next);
    onStoreChange(next);
    return created;
  }, [profile, store, onStoreChange]);

  const addBindingToProfile = useCallback(
    (factory: () => KeymapBinding) => {
      const current = ensureProfile();
      const binding = factory();
      const nextProfile: KeymapProfile = {
        ...current,
        bindings: [...current.bindings, binding],
      };
      const nextStore = upsertProfile(
        setActiveProfile(store, current.id),
        nextProfile,
      );
      saveStore(nextStore);
      onStoreChange(nextStore);
      onSelect(binding.id);
    },
    [ensureProfile, store, onStoreChange, onSelect],
  );

  const handleCreateProfile = () => {
    const created = createEmptyProfile(`Профіль ${store.profiles.length + 1}`);
    const next = setActiveProfile(upsertProfile(store, created), created.id);
    saveStore(next);
    onStoreChange(next);
    onSelect(null);
    toast.success("Профіль створено");
  };

  const handleDuplicate = () => {
    if (!store.activeProfileId) return;
    const next = duplicateProfile(store, store.activeProfileId);
    saveStore(next);
    onStoreChange(next);
    toast.success("Профіль скопійовано");
  };

  const handleDeleteProfile = () => {
    if (!store.activeProfileId) return;
    const next = deleteProfile(store, store.activeProfileId);
    saveStore(next);
    onStoreChange(next);
    onSelect(null);
    toast.success("Профіль видалено");
  };

  const handleRename = (name: string) => {
    if (!profile) return;
    updateProfile({ ...profile, name });
  };

  const selected = profile?.bindings.find((b) => b.id === selectedId) ?? null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal={false}>
      <SheetContent
        showOverlay={false}
        className="flex w-full flex-col gap-0 overflow-hidden border-l shadow-2xl sm:max-w-md"
        onEscapeKeyDown={(event) => {
          // Esc must not close the panel or exit edit mode.
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          // Keep panel open while dragging markers on the video.
          event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
      >
        <SheetHeader className="border-b pb-4 pr-8">
          <SheetTitle>Конструктор keymap</SheetTitle>
          <SheetDescription>
            Порожній за замовчуванням. Додайте тригери й прив&apos;яжіть
            клавішу або кнопку миші.
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto py-4">
          <div className="space-y-2">
            <Label>Профіль</Label>
            <div className="flex gap-2">
              <Select
                value={store.activeProfileId ?? undefined}
                onValueChange={(value) => {
                  const next = setActiveProfile(store, value);
                  saveStore(next);
                  onStoreChange(next);
                  onSelect(null);
                }}
                disabled={store.profiles.length === 0}
              >
                <SelectTrigger className="flex-1">
                  <SelectValue placeholder="Немає профілю" />
                </SelectTrigger>
                <SelectContent>
                  {store.profiles.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="icon" aria-label="Дії профілю">
                    <Plus className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuLabel>Профілі</DropdownMenuLabel>
                  <DropdownMenuItem onClick={handleCreateProfile}>
                    Створити профіль
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={handleDuplicate}
                    disabled={!store.activeProfileId}
                  >
                    <Copy className="mr-2 h-4 w-4" />
                    Дублювати
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={handleDeleteProfile}
                    disabled={!store.activeProfileId}
                    className="text-destructive"
                  >
                    <Trash2 className="mr-2 h-4 w-4" />
                    Видалити
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {profile && (
              <Input
                value={profile.name}
                onChange={(e) => handleRename(e.target.value)}
                placeholder="Назва профілю"
              />
            )}
          </div>

          <div className="space-y-2">
            <Label>Додати тригер</Label>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => addBindingToProfile(() => createTapBinding("tap"))}
              >
                Tap
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => addBindingToProfile(() => createTapBinding("hold"))}
              >
                Hold
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => addBindingToProfile(() => createJoystickBinding())}
              >
                <Gamepad2 className="mr-1 h-4 w-4" />
                Джойстик
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => addBindingToProfile(() => createAimBinding())}
              >
                <Crosshair className="mr-1 h-4 w-4" />
                Камера
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  addBindingToProfile(() => createProgramBinding())
                }
              >
                <ToggleLeft className="mr-1 h-4 w-4" />
                Програмована
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => addBindingToProfile(() => createAuxBinding())}
              >
                <Link2 className="mr-1 h-4 w-4" />
                Допоміжна
              </Button>
            </div>
            <Button
              type="button"
              variant="secondary"
              className="w-full"
              onClick={() => addBindingToProfile(() => wasdTemplate())}
            >
              Шаблон WASD
            </Button>
          </div>

          {profile && profile.bindings.length > 0 && (
            <div className="space-y-2">
              <Label>Тригери ({profile.bindings.length})</Label>
              <div className="flex flex-col gap-1">
                {profile.bindings.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => onSelect(b.id)}
                    className={`flex items-center justify-between rounded-md border px-3 py-2 text-left text-sm transition-colors ${
                      selectedId === b.id
                        ? "border-primary bg-accent"
                        : "hover:bg-accent/50"
                    }`}
                  >
                    <span className="font-medium">{b.label}</span>
                    <span className="text-xs text-muted-foreground uppercase">
                      {b.type}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {selected && profile && (
            <BindingProperties
              binding={selected}
              allBindings={profile.bindings}
              onChange={updateBinding}
              onDelete={() => removeBinding(selected.id)}
            />
          )}

          {!profile && (
            <p className="text-sm text-muted-foreground">
              Створіть профіль, щоб додавати тригери. Розкладка не
              попередньоналаштована.
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function BindingRadiusSlider({
  radius,
  onChange,
}: {
  radius: number;
  onChange: (radius: number) => void;
}) {
  const pct = Math.round((radius ?? 0.08) * 100);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <Label>Радіус дії</Label>
        <span className="text-xs text-muted-foreground">{pct}%</span>
      </div>
      <Slider
        min={1}
        max={25}
        step={1}
        value={[Math.min(25, Math.max(1, pct))]}
        onValueChange={([v]) => onChange(v / 100)}
      />
    </div>
  );
}

function BindingProperties({
  binding,
  allBindings,
  onChange,
  onDelete,
}: {
  binding: KeymapBinding;
  allBindings: KeymapBinding[];
  onChange: (binding: KeymapBinding) => void;
  onDelete: () => void;
}) {
  return (
    <div className="space-y-4 rounded-md border p-3">
      <div className="flex items-center justify-between">
        <Label className="text-base">Властивості</Label>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          onClick={onDelete}
        >
          <Trash2 className="mr-1 h-4 w-4" />
          Видалити
        </Button>
      </div>

      <div className="space-y-2">
        <Label>Назва</Label>
        <Input
          value={binding.label}
          onChange={(e) => onChange({ ...binding, label: e.target.value })}
        />
      </div>

      <BindingRadiusSlider
        radius={binding.radius}
        onChange={(radius) => onChange({ ...binding, radius })}
      />

      {(binding.type === "tap" || binding.type === "hold") && (
        <TapHoldProps binding={binding} onChange={onChange} />
      )}
      {binding.type === "joystick" && (
        <JoystickProps binding={binding} onChange={onChange} />
      )}
      {binding.type === "aim" && (
        <AimProps binding={binding} onChange={onChange} />
      )}
      {binding.type === "program" && (
        <ProgramProps
          binding={binding}
          allBindings={allBindings}
          onChange={onChange}
        />
      )}
      {binding.type === "aux" && (
        <AuxProps
          binding={binding}
          allBindings={allBindings}
          onChange={onChange}
        />
      )}
    </div>
  );
}

function AuxProps({
  binding,
  allBindings,
  onChange,
}: {
  binding: AuxBinding;
  allBindings: KeymapBinding[];
  onChange: (binding: KeymapBinding) => void;
}) {
  const parents = allBindings.filter(
    (b): b is TapBinding => b.type === "tap" || b.type === "hold",
  );

  return (
    <>
      <p className="text-xs text-muted-foreground">
        Окрема клавіша й точка. Одна літера може бути спільною для кількох
        батьків: або відмітьте кілька батьків у цьому тригері, або зробіть два
        aux з однаковою клавішею (різні точки) — спрацює лише armed.
      </p>
      <div className="space-y-2">
        <Label>Дія</Label>
        <Select
          value={binding.action ?? "tap"}
          onValueChange={(value) =>
            onChange({
              ...binding,
              action: value as "tap" | "hold",
            })
          }
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="tap">Точковий клік (tap)</SelectItem>
            <SelectItem value="hold">Утримання (hold)</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label>Клавіша</Label>
        <KeyCaptureButton
          value={binding.key}
          onChange={(key) => onChange({ ...binding, key })}
        />
      </div>
      <div className="space-y-2">
        <Label>Активна для тригерів</Label>
        <p className="text-xs text-muted-foreground">
          Після натискання батька ця кнопка активна, поки не оберете інший
          контекст. Одна й та сама клавіша — ок для всіх обраних батьків.
        </p>
        {parents.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            Спочатку додайте tap/hold (напр. зброї 1–4)
          </p>
        ) : (
          <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
            {parents.map((b) => {
              const checked = binding.parentBindingIds.includes(b.id);
              return (
                <label
                  key={b.id}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={checked}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...binding.parentBindingIds, b.id]
                        : binding.parentBindingIds.filter((id) => id !== b.id);
                      onChange({ ...binding, parentBindingIds: next });
                    }}
                  />
                  <span className="truncate">{b.label}</span>
                  <span className="text-xs text-muted-foreground uppercase">
                    {b.type}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {formatKeyLabel(b.key)}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function ProgramProps({
  binding,
  allBindings,
  onChange,
}: {
  binding: ProgramBinding;
  allBindings: KeymapBinding[];
  onChange: (binding: KeymapBinding) => void;
}) {
  const blockable = allBindings.filter((b) => b.id !== binding.id);

  return (
    <>
      <p className="text-xs text-muted-foreground">
        Одна клавіша: 1-й раз — тап ON, 2-й — тап OFF. У edit розставте дві
        точки на оверлеї. У play маркер показує наступну дію.
      </p>
      <div className="space-y-2">
        <Label>Клавіша</Label>
        <KeyCaptureButton
          value={binding.key}
          onChange={(key) => onChange({ ...binding, key })}
        />
      </div>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <Label>Зняти камеру при ON</Label>
          <p className="text-xs text-muted-foreground">
            Як F1: вільний курсор, поки режим відкритий. При OFF повертає
            камеру, якщо вона була увімкнена.
          </p>
        </div>
        <Switch
          checked={binding.releaseCamera}
          onCheckedChange={(releaseCamera) =>
            onChange({ ...binding, releaseCamera })
          }
        />
      </div>
      <div className="space-y-2">
        <Label>Чорний список тригерів</Label>
        <p className="text-xs text-muted-foreground">
          Заблоковані, поки цей режим активний (ON).
        </p>
        {blockable.length === 0 ? (
          <p className="text-xs text-muted-foreground">Немає інших тригерів</p>
        ) : (
          <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
            {blockable.map((b) => {
              const checked = binding.blockBindingIds.includes(b.id);
              return (
                <label
                  key={b.id}
                  className="flex cursor-pointer items-center gap-2 text-sm"
                >
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={checked}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? [...binding.blockBindingIds, b.id]
                        : binding.blockBindingIds.filter((id) => id !== b.id);
                      onChange({ ...binding, blockBindingIds: next });
                    }}
                  />
                  <span className="truncate">{b.label}</span>
                  <span className="text-xs text-muted-foreground uppercase">
                    {b.type}
                  </span>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}

function TapHoldProps({
  binding,
  onChange,
}: {
  binding: TapBinding;
  onChange: (binding: KeymapBinding) => void;
}) {
  const [source, setSource] = useState<"keyboard" | "mouse">(() =>
    isMouseToken(binding.key) ? "mouse" : "keyboard",
  );

  useEffect(() => {
    setSource(isMouseToken(binding.key) ? "mouse" : "keyboard");
  }, [binding.id]);

  useEffect(() => {
    if (!binding.key) return;
    setSource(isMouseToken(binding.key) ? "mouse" : "keyboard");
  }, [binding.key]);

  return (
    <>
      <div className="space-y-2">
        <Label>Тип</Label>
        <Select
          value={binding.type}
          onValueChange={(value) =>
            onChange({ ...binding, type: value as "tap" | "hold" })
          }
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="tap">Точковий клік (tap)</SelectItem>
            <SelectItem value="hold">Утримання (hold)</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label>Джерело</Label>
        <Select
          value={source}
          onValueChange={(value) => {
            const next = value as "keyboard" | "mouse";
            setSource(next);
            if (binding.key) onChange({ ...binding, key: "" });
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="keyboard">Клавіатура</SelectItem>
            <SelectItem value="mouse">Миша</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label>{source === "mouse" ? "Кнопка миші" : "Клавіша"}</Label>
        {source === "mouse" ? (
          <MouseCaptureButton
            value={binding.key}
            onChange={(key) => onChange({ ...binding, key })}
          />
        ) : (
          <KeyCaptureButton
            value={binding.key}
            onChange={(key) => onChange({ ...binding, key })}
          />
        )}
      </div>
    </>
  );
}

function JoystickProps({
  binding,
  onChange,
}: {
  binding: JoystickBinding;
  onChange: (binding: KeymapBinding) => void;
}) {
  const setKey = (dir: keyof JoystickBinding["keys"], code: string) => {
    onChange({ ...binding, keys: { ...binding.keys, [dir]: code } });
  };

  const extend = binding.extend;
  const extendEnabled = !!extend?.enabled;

  const setExtend = (next: JoystickExtend | null) => {
    onChange({ ...binding, extend: next });
  };

  const ensureExtend = (): JoystickExtend => {
    if (extend) {
      return {
        ...extend,
        mode: extend.mode ?? "hold",
        followDirection: extend.followDirection !== false,
        alwaysSprint: extend.alwaysSprint === true,
      };
    }
    return {
      enabled: true,
      key: "ShiftLeft",
      mode: "hold",
      targetX: binding.x,
      targetY: Math.max(0, binding.y - 0.12),
      followDirection: true,
      alwaysSprint: false,
    };
  };

  return (
    <>
      <div className="space-y-2">
        <Label>Up</Label>
        <KeyCaptureButton
          value={binding.keys.up}
          onChange={(code) => setKey("up", code)}
        />
      </div>
      <div className="space-y-2">
        <Label>Down</Label>
        <KeyCaptureButton
          value={binding.keys.down}
          onChange={(code) => setKey("down", code)}
        />
      </div>
      <div className="space-y-2">
        <Label>Left</Label>
        <KeyCaptureButton
          value={binding.keys.left}
          onChange={(code) => setKey("left", code)}
        />
      </div>
      <div className="space-y-2">
        <Label>Right</Label>
        <KeyCaptureButton
          value={binding.keys.right}
          onChange={(code) => setKey("right", code)}
        />
      </div>

      <div className="flex items-center justify-between gap-2 border-t pt-3">
        <div className="min-w-0">
          <Label>Протягування (sprint)</Label>
          <p className="text-xs text-muted-foreground">
            WASD + клавіша sprint — протягування stick (маркер = радіус / ціль).
          </p>
        </div>
        <Switch
          checked={extendEnabled}
          onCheckedChange={(enabled) => {
            if (!enabled) {
              setExtend(
                extend
                  ? { ...extend, enabled: false }
                  : null,
              );
              return;
            }
            setExtend({ ...ensureExtend(), enabled: true });
          }}
        />
      </div>

      {extendEnabled && extend && (
        <>
          <div className="space-y-2">
            <Label>Клавіша протягування</Label>
            <KeyCaptureButton
              value={extend.key}
              onChange={(key) => setExtend({ ...extend, key })}
            />
          </div>
          <div className="space-y-2">
            <Label>Режим клавіші</Label>
            <Select
              value={extend.mode ?? "hold"}
              disabled={extend.alwaysSprint === true}
              onValueChange={(value) =>
                setExtend({
                  ...extend,
                  mode: value as JoystickExtend["mode"],
                  // Switching to hold clears sticky-fixation semantics.
                  ...(value === "hold" ? { alwaysSprint: false } : {}),
                })
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="hold">
                  Утримання (hold)
                </SelectItem>
                <SelectItem value="tap">
                  Tap — фіксація (вкл/викл)
                </SelectItem>
                <SelectItem value="combined">
                  Комбінований (hold + tap)
                </SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {extend.alwaysSprint
                ? "Режим клавіші не використовується, поки увімкнено «Завжди біг»."
                : (extend.mode ?? "hold") === "hold"
                  ? "Утримуєте Shift — sprint; відпустили — ходьба."
                  : (extend.mode ?? "hold") === "tap"
                    ? "Короткий клік вмикає/вимикає фіксацію sprint."
                    : "Утримання = тимчасово; короткий клік = фіксація (повторний клік знімає)."}
            </p>
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <Label>Завжди біг</Label>
              <p className="text-xs text-muted-foreground">
                Поки затиснуто WASD — радіус sprint без Shift. Відпустили
                WASD — стоп (не фіксація). Не плутати з режимом «Tap».
              </p>
            </div>
            <Switch
              checked={extend.alwaysSprint === true}
              onCheckedChange={(alwaysSprint) =>
                setExtend({
                  ...extend,
                  alwaysSprint,
                  // Prefer hold semantics when turning always-sprint off.
                  ...(alwaysSprint ? {} : { mode: "hold" as const }),
                })
              }
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <Label>Sprint за напрямком WASD</Label>
              <p className="text-xs text-muted-foreground">
                Увімкнено: W+A / W+D біжать по діагоналі. Вимкнено: палець
                завжди на помаранчевому маркері (лише вперед).
              </p>
            </div>
            <Switch
              checked={extend.followDirection !== false}
              onCheckedChange={(followDirection) =>
                setExtend({ ...extend, followDirection })
              }
            />
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="w-full"
            onClick={() =>
              setExtend({
                ...extend,
                targetX: binding.x,
                targetY: Math.max(0, binding.y - 0.12),
              })
            }
          >
            Ціль = центр + вгору
          </Button>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label className="text-xs">Target X</Label>
              <Input
                type="number"
                step={0.01}
                min={0}
                max={1}
                value={extend.targetX}
                onChange={(e) =>
                  setExtend({
                    ...extend,
                    targetX: Number.parseFloat(e.target.value) || 0,
                  })
                }
              />
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Target Y</Label>
              <Input
                type="number"
                step={0.01}
                min={0}
                max={1}
                value={extend.targetY}
                onChange={(e) =>
                  setExtend({
                    ...extend,
                    targetY: Number.parseFloat(e.target.value) || 0,
                  })
                }
              />
            </div>
          </div>
        </>
      )}
    </>
  );
}

function AimProps({
  binding,
  onChange,
}: {
  binding: AimBinding;
  onChange: (binding: KeymapBinding) => void;
}) {
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Новий сектор з&apos;являється в центрі — перетягніть фіолетовий
        маркер. Камера активується клавішею F2 (play).
      </p>
      <div className="grid grid-cols-2 gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() =>
            onChange({ ...binding, sector: { ...CENTER_AIM_SECTOR } })
          }
        >
          Центр
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() =>
            onChange({ ...binding, sector: { ...DEFAULT_AIM_SECTOR } })
          }
        >
          Праві 50%
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label className="text-xs">X</Label>
          <Input
            type="number"
            step={0.05}
            min={0}
            max={1}
            value={binding.sector.x}
            onChange={(e) =>
              onChange({
                ...binding,
                sector: {
                  ...binding.sector,
                  x: Number.parseFloat(e.target.value) || 0,
                },
              })
            }
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">Y</Label>
          <Input
            type="number"
            step={0.05}
            min={0}
            max={1}
            value={binding.sector.y}
            onChange={(e) =>
              onChange({
                ...binding,
                sector: {
                  ...binding.sector,
                  y: Number.parseFloat(e.target.value) || 0,
                },
              })
            }
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">W</Label>
          <Input
            type="number"
            step={0.05}
            min={0.1}
            max={1}
            value={binding.sector.w}
            onChange={(e) =>
              onChange({
                ...binding,
                sector: {
                  ...binding.sector,
                  w: Number.parseFloat(e.target.value) || 0.5,
                },
              })
            }
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">H</Label>
          <Input
            type="number"
            step={0.05}
            min={0.1}
            max={1}
            value={binding.sector.h}
            onChange={(e) =>
              onChange({
                ...binding,
                sector: {
                  ...binding.sector,
                  h: Number.parseFloat(e.target.value) || 1,
                },
              })
            }
          />
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>Чутливість X</Label>
          <span className="text-xs text-muted-foreground">
            {binding.sensitivityX.toFixed(1)}
          </span>
        </div>
        <Slider
          min={0.2}
          max={4}
          step={0.1}
          value={[binding.sensitivityX]}
          onValueChange={([v]) => onChange({ ...binding, sensitivityX: v })}
        />
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label>Чутливість Y</Label>
          <span className="text-xs text-muted-foreground">
            {binding.sensitivityY.toFixed(1)}
          </span>
        </div>
        <Slider
          min={0.2}
          max={4}
          step={0.1}
          value={[binding.sensitivityY]}
          onValueChange={([v]) => onChange({ ...binding, sensitivityY: v })}
        />
      </div>

      <div className="flex items-center justify-between">
        <Label>Інвертувати Y</Label>
        <Switch
          checked={binding.invertY}
          onCheckedChange={(invertY) => onChange({ ...binding, invertY })}
        />
      </div>

      <div className="space-y-2">
        <Label>Клавіша камери</Label>
        <p className="text-xs text-muted-foreground">
          Одна кнопка: увімкнути / вимкнути камеру. За замовчуванням F1.
          Не став Esc / F2 / F3 / F4 / F11 — зарезервовані під сесію.
          Клік по відео камеру не чіпає. F4 — редактор, F2 — play.
        </p>
        <KeyCaptureButton
          value={binding.toggleKey}
          onChange={(toggleKey) => {
            if (
              toggleKey === "Escape" ||
              toggleKey === "F2" ||
              toggleKey === "F3" ||
              toggleKey === "F4" ||
              toggleKey === "F11"
            ) {
              toast.message(
                "Ця клавіша зарезервована (сесія) — оберіть іншу, напр. F1",
              );
              return;
            }
            onChange({ ...binding, toggleKey });
          }}
        />
      </div>
    </>
  );
}

/** Reloads store from localStorage (for external callers). */
export function readKeymapStore(): KeymapStore {
  return loadStore();
}
