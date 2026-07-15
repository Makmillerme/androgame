"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import type { KeymapProfile } from "@/types/androgame";
import { KeymapEngine } from "@/lib/keymap/engine";

interface KeymapRuntimeProps {
  profile: KeymapProfile;
  videoWidth: number;
  videoHeight: number;
  enabled?: boolean;
  wheelInvertY?: boolean;
  getLockTarget?: () => HTMLElement | null;
  onAimLockChange?: (locked: boolean) => void;
  onAimWantLockChange?: (wantsLock: boolean) => void;
  onProgramActiveChange?: (activeIds: string[]) => void;
  onProgramCameraPauseChange?: (paused: boolean) => void;
  onParentContextChange?: (parentId: string | null) => void;
  requestAimLockRef?: React.MutableRefObject<(() => void) | null>;
  requestAimUnlockRef?: React.MutableRefObject<(() => void) | null>;
  /** Sync hard stop (exit play): pointer lock + fingers + no further injects. */
  hardStopRef?: React.MutableRefObject<(() => void) | null>;
  /** Request pointer lock for aim as soon as the engine is ready. */
  autoAimLock?: boolean;
}

/**
 * Owns KeymapEngine for play mode.
 * Parent should mount only when videoWidth/Height > 0.
 * Size changes use updateVideoSize — do not remount on resolution ticks.
 */
export function KeymapRuntime({
  profile,
  videoWidth,
  videoHeight,
  enabled = true,
  wheelInvertY = false,
  getLockTarget,
  onAimLockChange,
  onAimWantLockChange,
  onProgramActiveChange,
  onProgramCameraPauseChange,
  onParentContextChange,
  requestAimLockRef,
  requestAimUnlockRef,
  hardStopRef,
  autoAimLock: _autoAimLock = false,
}: KeymapRuntimeProps) {
  // _autoAimLock kept for API compat; never auto-lock (needs user gesture).
  const engineRef = useRef<KeymapEngine | null>(null);
  const getLockTargetRef = useRef(getLockTarget);
  const onAimLockChangeRef = useRef(onAimLockChange);
  const onAimWantLockChangeRef = useRef(onAimWantLockChange);
  const onProgramActiveChangeRef = useRef(onProgramActiveChange);
  const onProgramCameraPauseChangeRef = useRef(onProgramCameraPauseChange);
  const onParentContextChangeRef = useRef(onParentContextChange);
  const profileRef = useRef(profile);

  useEffect(() => {
    getLockTargetRef.current = getLockTarget;
    onAimLockChangeRef.current = onAimLockChange;
    onAimWantLockChangeRef.current = onAimWantLockChange;
    onProgramActiveChangeRef.current = onProgramActiveChange;
    onProgramCameraPauseChangeRef.current = onProgramCameraPauseChange;
    onParentContextChangeRef.current = onParentContextChange;
  }, [
    getLockTarget,
    onAimLockChange,
    onAimWantLockChange,
    onProgramActiveChange,
    onProgramCameraPauseChange,
    onParentContextChange,
  ]);

  useEffect(() => {
    profileRef.current = profile;
    engineRef.current?.updateProfile(profile);
  }, [profile]);

  useEffect(() => {
    engineRef.current?.updateVideoSize(videoWidth, videoHeight);
  }, [videoWidth, videoHeight]);

  useEffect(() => {
    engineRef.current?.updateWheelInvertY(wheelInvertY);
  }, [wheelInvertY]);

  useLayoutEffect(() => {
    const clearRefs = () => {
      if (requestAimLockRef) requestAimLockRef.current = null;
      if (requestAimUnlockRef) requestAimUnlockRef.current = null;
      if (hardStopRef) hardStopRef.current = null;
    };

    if (!enabled || !window.androgame || !videoWidth || !videoHeight) {
      engineRef.current?.hardStop();
      engineRef.current?.dispose();
      engineRef.current = null;
      clearRefs();
      return;
    }

    const engine = new KeymapEngine(profileRef.current, {
      videoWidth,
      videoHeight,
      wheelInvertY,
      getLockTarget: () => getLockTargetRef.current?.() ?? null,
      onAimLockChange: (locked) => onAimLockChangeRef.current?.(locked),
      onAimWantLockChange: (wants) => onAimWantLockChangeRef.current?.(wants),
      onProgramActiveChange: (ids) =>
        onProgramActiveChangeRef.current?.(ids),
      onProgramCameraPauseChange: (paused) =>
        onProgramCameraPauseChangeRef.current?.(paused),
      onParentContextChange: (parentId) =>
        onParentContextChangeRef.current?.(parentId),
    });
    engineRef.current = engine;

    if (requestAimLockRef) {
      requestAimLockRef.current = () => {
        void engine.requestAimLock();
      };
    }
    // Unlock = soft aim unlock only. Never hardStop here — that killed PLAY while
    // the React tree still thought keymap was active (dead engine, no remount).
    if (requestAimUnlockRef) {
      requestAimUnlockRef.current = () => {
        void engine.releaseAimLock();
      };
    }
    if (hardStopRef) {
      hardStopRef.current = () => {
        engine.hardStop();
      };
    }

    // autoAimLock ignored: camera is Esc-only (no click reclaim).

    return () => {
      engine.hardStop();
      engine.dispose();
      if (engineRef.current === engine) engineRef.current = null;
      clearRefs();
    };
    // videoWidth/Height intentionally omitted after first create — see updateVideoSize effect.
    // Parent remounts this component when leaving play; within play, size ticks must not recreate engine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    profile.id,
    _autoAimLock,
    requestAimLockRef,
    requestAimUnlockRef,
    hardStopRef,
    // Include initial size gate only as truthy flip: remount parent when size becomes available.
    videoWidth > 0 && videoHeight > 0,
  ]);

  return null;
}
