"use client";

import { useCallback, useState } from "react";
import { useRouter } from "next/navigation";
import { Smartphone } from "lucide-react";
import { DeviceList } from "@/components/devices/device-list";

const SESSION_STORAGE_KEY = "androgame:session";

export default function HomePage() {
  const router = useRouter();
  const [connectingSerial, setConnectingSerial] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleConnect = useCallback(
    (serial: string) => {
      if (!window.androgame) {
        setError("Launch AndroGame via Electron (`npm run dev`).");
        return;
      }

      setConnectingSerial(serial);
      setError(null);

      try {
        sessionStorage.setItem(
          SESSION_STORAGE_KEY,
          JSON.stringify({ serial }),
        );
        router.push("/session/");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Navigation failed");
        setConnectingSerial(null);
      }
    },
    [router],
  );

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-4xl flex-col gap-8 px-6 py-10">
      <header className="flex items-center gap-3">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/15 text-primary">
          <Smartphone className="h-6 w-6" />
        </div>
        <div>
          <h1 className="text-3xl font-bold tracking-tight">AndroGame</h1>
          <p className="text-muted-foreground">USB Android mirror via scrcpy</p>
        </div>
      </header>

      {error && (
        <p className="text-sm text-destructive">{error}</p>
      )}

      <section className="space-y-4">
        <h2 className="text-lg font-semibold">Connected devices</h2>
        <DeviceList
          onConnect={(serial) => handleConnect(serial)}
          connectingSerial={connectingSerial}
        />
      </section>
    </div>
  );
}
