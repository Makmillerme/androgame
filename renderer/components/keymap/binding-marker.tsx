"use client";

/**
 * Drag helpers for keymap markers. Positioning logic lives in KeymapOverlay;
 * this module exports shared types for editor integrations.
 */
export type BindingDragPayload = {
  id: string;
  x: number;
  y: number;
};

export function clampNorm(value: number): number {
  return Math.min(1, Math.max(0, value));
}
