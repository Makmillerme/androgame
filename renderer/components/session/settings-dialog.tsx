"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { describeError } from "@/lib/notify";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { StreamSettings, StreamStats, UsbPortInfo } from "@/types/androgame";

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  serial: string;
  stats: StreamStats | null;
  onApplied?: (result: { restarted: boolean }) => void;
}

const FPS_OPTIONS = [
  { value: 30, label: "30 FPS" },
  { value: 60, label: "60 FPS" },
  { value: 90, label: "90 FPS" },
  { value: 120, label: "120 FPS (експериментально)" },
];
const RESOLUTION_OPTIONS = [
  { label: "Native", value: "0" },
  { label: "1080p", value: "1080" },
  { label: "720p", value: "720" },
  { label: "480p", value: "480" },
];

type GamingPreset = {
  id: string;
  label: string;
  hint: string;
  values: Pick<StreamSettings, "maxFps" | "maxSize" | "videoBitRate">;
};

// Gaming presets tuned for USB scrcpy: lower resolution buys headroom for
// high FPS, which matters more than raw sharpness for responsiveness.
const GAMING_PRESETS: GamingPreset[] = [
  {
    id: "esports",
    label: "Кіберспорт",
    hint: "90 FPS · 720p · мін. затримка",
    values: { maxFps: 90, maxSize: 720, videoBitRate: 8_000_000 },
  },
  {
    id: "balanced",
    label: "Баланс",
    hint: "60 FPS · 1080p",
    values: { maxFps: 60, maxSize: 1080, videoBitRate: 10_000_000 },
  },
  {
    id: "quality",
    label: "Якість",
    hint: "60 FPS · Native · високий бітрейт",
    values: { maxFps: 60, maxSize: 0, videoBitRate: 16_000_000 },
  },
];

function buildRecommendations(
  usb: UsbPortInfo | null,
  stats: StreamStats | null,
  settings: StreamSettings | null,
) {
  const items: string[] = [];

  if (usb?.found) {
    if (usb.controllerType === "EHCI" || usb.controllerType === "OHCI") {
      items.push(
        "Пристрій підключено через USB 2.0 контролер. Для вищої якості спробуйте порт USB 3.0 (зазвичай синій).",
      );
    }
    if ((usb.hubDepth ?? 0) > 0) {
      items.push(
        "Між ПК і телефоном є USB-хаб. Підключіть кабель напряму до порту материнської плати.",
      );
    }
  }

  if (stats && settings) {
    const configuredMbps = settings.videoBitRate / 1_000_000;
    if (stats.bitrateMbps > 0 && stats.bitrateMbps < configuredMbps * 0.8) {
      items.push(
        "Виміряна пропускна здатність нижча за налаштований бітрейт. Спробуйте інший кабель/порт або зменшіть бітрейт.",
      );
    }
    if (stats.pipelineLatencyMs > 80) {
      items.push(
        "Висока затримка конвеєра. Зменшіть роздільність або FPS для стабільнішого відгуку.",
      );
    }
    if (stats.droppedFrames > 3) {
      items.push(
        "Декодер пропускає кадри. Зменшіть maxSize або бітрейт, або перевірте USB-з'єднання.",
      );
    }
  }

  if (items.length === 0) {
    items.push("З'єднання виглядає стабільним. Поточні налаштування відповідають каналу.");
  }

  return items;
}

export function SettingsDialog({
  open,
  onOpenChange,
  serial,
  stats,
  onApplied,
}: SettingsDialogProps) {
  const [settings, setSettings] = useState<StreamSettings | null>(null);
  const [baseline, setBaseline] = useState<StreamSettings | null>(null);
  const [usbInfo, setUsbInfo] = useState<UsbPortInfo | null>(null);
  const [loadingUsb, setLoadingUsb] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadSettings = useCallback(async () => {
    if (!window.androgame) return;
    const next = await window.androgame.settings.get();
    setSettings(next);
    setBaseline(next);
  }, []);

  const loadUsb = useCallback(
    async (forceRefresh = false) => {
      if (!window.androgame || !serial) return;
      setLoadingUsb(true);
      try {
        const info = await window.androgame.usb.getInfo(serial, forceRefresh);
        setUsbInfo(info);
      } finally {
        setLoadingUsb(false);
      }
    },
    [serial],
  );

  useEffect(() => {
    if (!open) return;
    void loadSettings();
    void loadUsb();
  }, [open, loadSettings, loadUsb]);

  const recommendations = useMemo(
    () => buildRecommendations(usbInfo, stats, settings),
    [usbInfo, stats, settings],
  );

  const applyPreset = useCallback((preset: GamingPreset) => {
    setSettings((prev) => (prev ? { ...prev, ...preset.values } : prev));
  }, []);

  const highLoadWarning =
    !!settings && settings.maxFps >= 90 && settings.maxSize === 0;

  const isDirty =
    !!settings &&
    !!baseline &&
    (settings.maxSize !== baseline.maxSize ||
      settings.maxFps !== baseline.maxFps ||
      settings.videoBitRate !== baseline.videoBitRate ||
      settings.videoCodec !== baseline.videoCodec ||
      settings.audioEnabled !== baseline.audioEnabled ||
      settings.wheelInvertY !== baseline.wheelInvertY);

  const handleApply = async () => {
    if (!settings || !window.androgame) return;
    if (!isDirty) {
      toast.message("Немає змін — перепідключення не потрібне");
      onOpenChange(false);
      return;
    }
    setApplying(true);
    setError(null);
    try {
      const result = await window.androgame.settings.update(settings);
      onApplied?.({ restarted: result.restarted });
      onOpenChange(false);
      if (result.restarted) {
        toast.success("Налаштування застосовано, потік перепідключено");
      } else {
        toast.success("Налаштування збережено");
      }
    } catch (err) {
      const message = describeError(err, "Не вдалося застосувати налаштування");
      setError(message);
      toast.error(message);
    } finally {
      setApplying(false);
    }
  };

  const bitrateMbps = settings ? Math.round(settings.videoBitRate / 1_000_000) : 8;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] max-w-2xl flex-col gap-0 overflow-hidden p-0">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>Налаштування</DialogTitle>
          <DialogDescription>
            Загальні параметри, продуктивність, якість відео та діагностика USB.
          </DialogDescription>
        </DialogHeader>

        {!settings ? (
          <div className="px-6 py-8 text-sm text-muted-foreground">Завантаження...</div>
        ) : (
          <Tabs defaultValue="general" className="flex min-h-0 flex-1 flex-col">
            <div className="border-b px-6">
              <TabsList className="h-11 w-full justify-start gap-1 bg-transparent p-0">
                <TabsTrigger value="general">Загальні</TabsTrigger>
                <TabsTrigger value="performance">Продуктивність</TabsTrigger>
                <TabsTrigger value="quality">Якість відео</TabsTrigger>
                <TabsTrigger value="connection">З&apos;єднання</TabsTrigger>
              </TabsList>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              <TabsContent value="general" className="mt-0 space-y-4">
                <div className="flex items-center justify-between gap-4 rounded-md border p-3">
                  <div className="space-y-1">
                    <Label htmlFor="wheel-invert-y">Інвертувати колесо миші</Label>
                    <p className="text-xs text-muted-foreground">
                      Змінює напрямок прокрутки екрана телефону (колесо над
                      відео). Застосовується одразу, без перепідключення.
                    </p>
                  </div>
                  <Switch
                    id="wheel-invert-y"
                    checked={!!settings.wheelInvertY}
                    onCheckedChange={(checked) =>
                      setSettings((prev) =>
                        prev ? { ...prev, wheelInvertY: checked } : prev,
                      )
                    }
                  />
                </div>

                <div className="flex items-center justify-between gap-4 rounded-md border p-3">
                  <div className="space-y-1">
                    <Label htmlFor="audio-enabled">Звук з телефону</Label>
                    <p className="text-xs text-muted-foreground">
                      Opus 128 kbps по USB. Потребує перепідключення потоку.
                      За замовчуванням вимкнено (менше навантаження).
                    </p>
                  </div>
                  <Switch
                    id="audio-enabled"
                    checked={!!settings.audioEnabled}
                    onCheckedChange={(checked) =>
                      setSettings((prev) =>
                        prev ? { ...prev, audioEnabled: checked } : prev,
                      )
                    }
                  />
                </div>
              </TabsContent>

              <TabsContent value="performance" className="mt-0 space-y-6">
                <div className="space-y-2">
                  <Label>Ігрові пресети</Label>
                  <div className="grid grid-cols-3 gap-2">
                    {GAMING_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => applyPreset(preset)}
                        className="flex flex-col items-start gap-1 rounded-md border p-3 text-left transition-colors hover:border-primary hover:bg-accent"
                      >
                        <span className="text-sm font-medium">{preset.label}</span>
                        <span className="text-xs text-muted-foreground">
                          {preset.hint}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <Label>Max FPS</Label>
                  <Select
                    value={String(settings.maxFps)}
                    onValueChange={(value) =>
                      setSettings((prev) =>
                        prev ? { ...prev, maxFps: Number.parseInt(value, 10) } : prev,
                      )
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {FPS_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={String(option.value)}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <Label>Бітрейт</Label>
                    <span className="text-sm text-muted-foreground">{bitrateMbps} Mbps</span>
                  </div>
                  <Slider
                    min={2}
                    max={16}
                    step={1}
                    value={[bitrateMbps]}
                    onValueChange={([value]) =>
                      setSettings((prev) =>
                        prev
                          ? { ...prev, videoBitRate: value * 1_000_000 }
                          : prev,
                      )
                    }
                  />
                </div>

                {highLoadWarning && (
                  <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-600 dark:text-amber-400">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      Native роздільність разом із 90+ FPS сильно навантажує кодек
                      і USB-канал. Якщо бачите просідання FPS або пропущені кадри —
                      зменшіть роздільність до 1080p/720p.
                    </span>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="quality" className="mt-0 space-y-6">
                <div className="space-y-2">
                  <Label>Роздільність (maxSize)</Label>
                  <Select
                    value={String(settings.maxSize)}
                    onValueChange={(value) =>
                      setSettings((prev) =>
                        prev
                          ? { ...prev, maxSize: Number.parseInt(value, 10) }
                          : prev,
                      )
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {RESOLUTION_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Кодек</Label>
                  <Select
                    value={settings.videoCodec}
                    onValueChange={(value) =>
                      setSettings((prev) =>
                        prev
                          ? {
                              ...prev,
                              videoCodec: value as StreamSettings["videoCodec"],
                            }
                          : prev,
                      )
                    }
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="h264">H.264 (рекомендовано)</SelectItem>
                      <SelectItem value="h265">H.265 (експериментально)</SelectItem>
                      <SelectItem value="av1">AV1 (експериментально)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </TabsContent>

              <TabsContent value="connection" className="mt-0 space-y-4">
                <Card>
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                    <div>
                      <CardTitle className="text-base">USB-порт (Windows)</CardTitle>
                      <CardDescription>
                        Дані визначені через PnP, не виміряна швидкість лінії.
                      </CardDescription>
                    </div>
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => void loadUsb(true)}
                      disabled={loadingUsb}
                    >
                      <RefreshCw className={`h-4 w-4 ${loadingUsb ? "animate-spin" : ""}`} />
                    </Button>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    {usbInfo?.found ? (
                      <>
                        <p>
                          <span className="text-muted-foreground">Порт: </span>
                          {usbInfo.locationInfo || "Невідомо"}
                        </p>
                        <p>
                          <span className="text-muted-foreground">Контролер: </span>
                          {usbInfo.controllerName || "Невідомо"}
                        </p>
                        <p>
                          <span className="text-muted-foreground">Тип: </span>
                          {usbInfo.likelyUsbVersion || usbInfo.controllerType || "Невідомо"}
                        </p>
                        <p>
                          <span className="text-muted-foreground">Хабів у ланцюгу: </span>
                          {usbInfo.hubDepth ?? 0}
                        </p>
                      </>
                    ) : (
                      <p className="text-muted-foreground">
                        {usbInfo?.error || "Не вдалося визначити USB-порт для цього пристрою."}
                      </p>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">Пропускна здатність потоку</CardTitle>
                    <CardDescription>
                      Виміряно з реального відеопотоку в HUD.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm">
                    <p>
                      <span className="text-muted-foreground">Налаштовано: </span>
                      {bitrateMbps} Mbps
                    </p>
                    <p>
                      <span className="text-muted-foreground">Виміряно: </span>
                      {stats ? `${stats.bitrateMbps} Mbps` : "—"}
                    </p>
                    <p>
                      <span className="text-muted-foreground">Pipe (main→renderer): </span>
                      {stats ? `${stats.pipelineLatencyMs} ms` : "—"}
                    </p>
                    <p>
                      <span className="text-muted-foreground">PTS jitter: </span>
                      {stats ? `${stats.ptsJitterMs} ms` : "—"}
                    </p>
                    <p>
                      <span className="text-muted-foreground">Decode/present: </span>
                      {stats ? `${stats.decodeMs} ms` : "—"}
                    </p>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base">Рекомендації</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground">
                      {recommendations.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
              </TabsContent>
            </div>
          </Tabs>
        )}

        <DialogFooter className="border-t px-6 py-4">
          {error && <p className="mr-auto text-sm text-destructive">{error}</p>}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Скасувати
          </Button>
          <Button
            onClick={() => void handleApply()}
            disabled={!settings || applying || !isDirty}
          >
            {applying ? "Перепідключення..." : "Застосувати"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
