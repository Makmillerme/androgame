"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { SessionView } from "@/components/session/session-view";
import type { SessionInfo } from "@/types/androgame";

const SESSION_STORAGE_KEY = "androgame:session";

export default function SessionPage() {
  const router = useRouter();
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) {
      router.replace("/");
      return;
    }

    let serial: string;
    try {
      const parsed = JSON.parse(raw) as { serial: string };
      serial = parsed.serial;
      if (!serial) throw new Error("Missing serial");
    } catch {
      router.replace("/");
      return;
    }

    if (!window.androgame) {
      setError("Launch AndroGame via Electron (`npm run dev`).");
      return;
    }

    let cancelled = false;

    void (async () => {
      try {
        const status = await window.androgame.session.status();
        if (
          status.connected &&
          status.serial === serial &&
          status.width > 0 &&
          status.height > 0
        ) {
          if (!cancelled) {
            setSession({
              serial,
              deviceName: status.deviceName ?? serial,
              width: status.width,
              height: status.height,
            });
          }
          return;
        }

        const info = await window.androgame.session.connect(serial);
        if (!cancelled) setSession(info);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Connection failed");
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [router]);

  if (error) {
    return (
      <div className="flex h-screen items-center justify-center text-destructive">
        {error}
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex h-screen items-center justify-center text-muted-foreground">
        Connecting...
      </div>
    );
  }

  return <SessionView serial={session.serial} deviceName={session.deviceName} />;
}
