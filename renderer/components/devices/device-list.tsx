"use client";

import { useEffect, useState } from "react";
import { Smartphone, Usb, AlertTriangle } from "lucide-react";
import type { DeviceInfo } from "@/types/androgame";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

interface DeviceListProps {
  onConnect: (serial: string) => void;
  connectingSerial?: string | null;
}

function stateBadge(state: DeviceInfo["state"]) {
  switch (state) {
    case "device":
      return <Badge variant="success">Ready</Badge>;
    case "unauthorized":
      return <Badge variant="destructive">Unauthorized</Badge>;
    case "offline":
      return <Badge variant="secondary">Offline</Badge>;
    default:
      return <Badge variant="outline">{state}</Badge>;
  }
}

export function DeviceList({ onConnect, connectingSerial }: DeviceListProps) {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;

    const waitForBridge = async () => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (cancelled) return;
        if (window.androgame) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      if (cancelled) return;

      if (!window.androgame) {
        setError(
          "Electron bridge unavailable. Restart via `npm run dev` (not browser localhost).",
        );
        setLoading(false);
        return;
      }

      try {
        const list = await window.androgame.devices.list();
        if (!cancelled) {
          setDevices(list);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to list devices",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }

      if (cancelled) return;
      dispose = window.androgame.devices.onChanged(setDevices);
    };

    void waitForBridge();

    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  if (loading) {
    return (
      <Card>
        <CardContent className="py-10 text-center text-muted-foreground">
          Scanning USB devices...
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="border-destructive/40">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-destructive">
            <AlertTriangle className="h-5 w-5" />
            ADB Error
          </CardTitle>
          <CardDescription>{error}</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (devices.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Usb className="h-5 w-5" />
            No devices found
          </CardTitle>
          <CardDescription>
            Connect your phone via USB, enable USB debugging, and confirm the RSA
            prompt on the device. On OnePlus/Oppo also enable USB debugging
            (Security Settings).
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <div className="grid gap-4">
      {devices.map((device) => {
        const label =
          device.model ?? device.product ?? device.device ?? device.serial;
        const canConnect = device.state === "device";
        const isConnecting = connectingSerial === device.serial;

        return (
          <Card key={device.serial}>
            <CardHeader className="flex flex-row items-start justify-between gap-4 space-y-0">
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-lg">
                  <Smartphone className="h-5 w-5" />
                  {label}
                </CardTitle>
                <CardDescription className="font-mono text-xs">
                  {device.serial}
                </CardDescription>
              </div>
              {stateBadge(device.state)}
            </CardHeader>
            <CardContent className="flex items-center justify-end gap-4">
              {device.state === "unauthorized" && (
                <p className="mr-auto text-sm text-muted-foreground">
                  Confirm the debugging authorization dialog on your phone.
                </p>
              )}
              <Button
                disabled={!canConnect || Boolean(connectingSerial)}
                onClick={() => onConnect(device.serial)}
              >
                {isConnecting ? "Connecting..." : "Connect"}
              </Button>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
