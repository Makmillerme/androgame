"use client";

import { useRef } from "react";
import type {
  AimBinding,
  AuxBinding,
  KeymapBinding,
  ProgramBinding,
} from "@/types/androgame";
import {
  bindingCenterPixels,
  formatKeyLabel,
  resolveAimToggleKey,
  sectorRectPixels,
} from "@/lib/keymap/storage";

interface KeymapOverlayProps {
  bindings: KeymapBinding[];
  videoWidth: number;
  videoHeight: number;
  editMode?: boolean;
  selectedId?: string | null;
  /** Program binding ids currently in ON (open) state — play marker uses OFF point. */
  programActiveIds?: string[];
  /** Active tap/hold parent — play shows only aux armed for this id. */
  parentContextId?: string | null;
  onMove?: (id: string, x: number, y: number) => void;
}

function clientToNorm(
  svg: SVGSVGElement,
  clientX: number,
  clientY: number,
  videoWidth: number,
  videoHeight: number,
): { x: number; y: number } | null {
  const ctm = svg.getScreenCTM();
  if (!ctm) return null;
  const pt = svg.createSVGPoint();
  pt.x = clientX;
  pt.y = clientY;
  const local = pt.matrixTransform(ctm.inverse());
  return {
    x: Math.min(1, Math.max(0, local.x / videoWidth)),
    y: Math.min(1, Math.max(0, local.y / videoHeight)),
  };
}

function BindingLabel({
  x,
  y,
  primary,
  secondary,
}: {
  x: number;
  y: number;
  primary: string;
  secondary?: string;
}) {
  return (
    <>
      <text
        x={x}
        y={y + 4}
        textAnchor="middle"
        fill="white"
        fontSize={12}
        style={{ pointerEvents: "none" }}
      >
        {primary}
      </text>
      {secondary ? (
        <text
          x={x}
          y={y - 28}
          textAnchor="middle"
          fill="rgba(255,255,255,0.85)"
          fontSize={11}
          style={{ pointerEvents: "none" }}
        >
          {secondary}
        </text>
      ) : null}
    </>
  );
}

const DRAG_THRESHOLD_PX = 4;

export function KeymapOverlay({
  bindings,
  videoWidth,
  videoHeight,
  editMode = false,
  selectedId = null,
  programActiveIds = [],
  parentContextId = null,
  onMove,
}: KeymapOverlayProps) {
  const draggedRef = useRef(false);
  const programActiveSet = new Set(programActiveIds);

  if (!videoWidth || !videoHeight) return null;

  const startDrag = (
    event: React.PointerEvent<Element>,
    binding: KeymapBinding,
    mode: "point" | "aim-origin" | "extend-target" | "program-on" | "program-off",
  ) => {
    if (!editMode) return;
    event.preventDefault();
    event.stopPropagation();

    const svg = (event.currentTarget as SVGElement).ownerSVGElement;
    if (!svg) return;

    const target = event.currentTarget as Element;
    target.setPointerCapture(event.pointerId);

    draggedRef.current = false;
    const startX = event.clientX;
    const startY = event.clientY;
    const startAim =
      binding.type === "aim" ? { ...binding.sector } : null;

    const onMovePtr = (ev: PointerEvent) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (dist > DRAG_THRESHOLD_PX) draggedRef.current = true;
      if (!onMove || !draggedRef.current) return;

      if (mode === "aim-origin" && startAim) {
        const from = clientToNorm(svg, startX, startY, videoWidth, videoHeight);
        const to = clientToNorm(
          svg,
          ev.clientX,
          ev.clientY,
          videoWidth,
          videoHeight,
        );
        if (!from || !to) return;
        const ndx = to.x - from.x;
        const ndy = to.y - from.y;
        const nx = Math.min(1 - startAim.w, Math.max(0, startAim.x + ndx));
        const ny = Math.min(1 - startAim.h, Math.max(0, startAim.y + ndy));
        onMove(binding.id, nx, ny);
        return;
      }

      const norm = clientToNorm(
        svg,
        ev.clientX,
        ev.clientY,
        videoWidth,
        videoHeight,
      );
      if (!norm) return;
      if (mode === "extend-target") {
        onMove(`${binding.id}::extend`, norm.x, norm.y);
        return;
      }
      if (mode === "program-on") {
        onMove(`${binding.id}::program-on`, norm.x, norm.y);
        return;
      }
      if (mode === "program-off") {
        onMove(`${binding.id}::program-off`, norm.x, norm.y);
        return;
      }
      onMove(binding.id, norm.x, norm.y);
    };

    const onUp = (ev: PointerEvent) => {
      try {
        target.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      window.removeEventListener("pointermove", onMovePtr);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMovePtr);
    window.addEventListener("pointerup", onUp);
  };

  const aimBindings = bindings.filter((b) => b.type === "aim");
  const otherBindings = bindings.filter((b) => b.type !== "aim");

  return (
    <svg
      className="pointer-events-none absolute inset-0 z-20 h-full w-full"
      viewBox={`0 0 ${videoWidth} ${videoHeight}`}
      preserveAspectRatio="xMidYMid meet"
    >
      {/* Aim first (under), others on top so they stay grabable */}
      {aimBindings.map((binding) => (
        <AimShape
          key={binding.id}
          binding={binding}
          videoWidth={videoWidth}
          videoHeight={videoHeight}
          selected={selectedId === binding.id}
          editMode={editMode}
          onPointerDownHandle={(e) => startDrag(e, binding, "aim-origin")}
        />
      ))}

      {otherBindings.map((binding) => {
        const selected = selectedId === binding.id;
        const strokeWidth = selected ? 3 : 2;

        if (binding.type === "wheel") return null;

        if (binding.type === "program") {
          return (
            <ProgramShape
              key={binding.id}
              binding={binding}
              videoWidth={videoWidth}
              videoHeight={videoHeight}
              selected={selected}
              editMode={editMode}
              strokeWidth={strokeWidth}
              open={programActiveSet.has(binding.id)}
              onDragOn={(e) => startDrag(e, binding, "program-on")}
              onDragOff={(e) => startDrag(e, binding, "program-off")}
            />
          );
        }

        if (binding.type === "aux") {
          // Play: show only aux armed by current parent — avoids key/marker clashes.
          // Edit: always show so the user can place every helper.
          if (
            !editMode &&
            (!parentContextId ||
              !binding.parentBindingIds.includes(parentContextId))
          ) {
            return null;
          }
          return (
            <AuxShape
              key={binding.id}
              binding={binding}
              allBindings={bindings}
              videoWidth={videoWidth}
              videoHeight={videoHeight}
              selected={selected}
              editMode={editMode}
              strokeWidth={strokeWidth}
              onDrag={(e) => startDrag(e, binding, "point")}
            />
          );
        }

        const { x, y, radius } = bindingCenterPixels(
          binding,
          videoWidth,
          videoHeight,
        );

        if (binding.type === "joystick") {
          const extend = binding.extend;
          const showExtend = !!extend?.enabled;
          const ex = showExtend ? extend.targetX * videoWidth : 0;
          const ey = showExtend ? extend.targetY * videoHeight : 0;
          return (
            <g key={binding.id}>
              {showExtend && (
                <>
                  <line
                    x1={x}
                    y1={y}
                    x2={ex}
                    y2={ey}
                    stroke="rgba(251,146,60,0.75)"
                    strokeWidth={2}
                    strokeDasharray="6 4"
                    style={{ pointerEvents: "none" }}
                  />
                  <g
                    className={editMode ? "pointer-events-auto" : undefined}
                    style={{ cursor: editMode ? "grab" : "default" }}
                    onPointerDown={(e) =>
                      startDrag(e, binding, "extend-target")
                    }
                  >
                    <circle cx={ex} cy={ey} r={28} fill="transparent" />
                    <circle
                      cx={ex}
                      cy={ey}
                      r={14}
                      fill="rgba(251,146,60,0.35)"
                      stroke="rgba(251,146,60,0.95)"
                      strokeWidth={2}
                    />
                    <BindingLabel
                      x={ex}
                      y={ey - 22}
                      primary="Sprint"
                      secondary={formatKeyLabel(extend.key)}
                    />
                  </g>
                </>
              )}
              <g
                className={editMode ? "pointer-events-auto" : undefined}
                style={{ cursor: editMode ? "grab" : "default" }}
                onPointerDown={(e) => startDrag(e, binding, "point")}
              >
                <circle
                  cx={x}
                  cy={y}
                  r={Math.max(radius, 28)}
                  fill="transparent"
                />
                <circle
                  cx={x}
                  cy={y}
                  r={radius}
                  fill="rgba(59,130,246,0.18)"
                  stroke={selected ? "#93c5fd" : "rgba(96,165,250,0.85)"}
                  strokeWidth={strokeWidth}
                />
                <circle cx={x} cy={y} r={10} fill="rgba(96,165,250,0.9)" />
                <BindingLabel
                  x={x}
                  y={y - radius - 10}
                  primary={binding.label}
                  secondary={`${formatKeyLabel(binding.keys.up)}${formatKeyLabel(binding.keys.left)}${formatKeyLabel(binding.keys.down)}${formatKeyLabel(binding.keys.right)}`}
                />
              </g>
            </g>
          );
        }

        const isHold = binding.type === "hold";
        return (
          <g
            key={binding.id}
            className={editMode ? "pointer-events-auto" : undefined}
            style={{ cursor: editMode ? "grab" : "default" }}
            onPointerDown={(e) => startDrag(e, binding, "point")}
          >
            <circle
              cx={x}
              cy={y}
              r={Math.max(radius, 28)}
              fill="transparent"
            />
            <circle
              cx={x}
              cy={y}
              r={radius}
              fill={isHold ? "rgba(245,158,11,0.22)" : "rgba(16,185,129,0.22)"}
              stroke={
                selected
                  ? "#fde68a"
                  : isHold
                    ? "rgba(251,191,36,0.95)"
                    : "rgba(52,211,153,0.95)"
              }
              strokeWidth={strokeWidth}
            />
            <BindingLabel
              x={x}
              y={y}
              primary={binding.label}
              secondary={formatKeyLabel(binding.key)}
            />
          </g>
        );
      })}

      {editMode && (
        <text x={16} y={28} fill="rgba(255,255,255,0.9)" fontSize={13}>
          EDIT · клік по екрану · F4 — вихід · перетягніть маркери
        </text>
      )}
    </svg>
  );
}

function AuxShape({
  binding,
  allBindings,
  videoWidth,
  videoHeight,
  selected,
  editMode,
  strokeWidth,
  onDrag,
}: {
  binding: AuxBinding;
  allBindings: KeymapBinding[];
  videoWidth: number;
  videoHeight: number;
  selected: boolean;
  editMode: boolean;
  strokeWidth: number;
  onDrag: (e: React.PointerEvent<SVGElement>) => void;
}) {
  const { x, y, radius } = bindingCenterPixels(
    binding,
    videoWidth,
    videoHeight,
  );
  const parentLabels = binding.parentBindingIds
    .map((id) => allBindings.find((b) => b.id === id)?.label)
    .filter((label): label is string => !!label);
  const action = binding.action === "hold" ? "hold" : "tap";
  const secondary = parentLabels.length
    ? `${formatKeyLabel(binding.key)} · ${action} · ${parentLabels.join("+")}`
    : `${formatKeyLabel(binding.key)} · ${action} · ?`;

  return (
    <g
      className={editMode ? "pointer-events-auto" : undefined}
      style={{ cursor: editMode ? "grab" : "default" }}
      onPointerDown={onDrag}
    >
      <circle cx={x} cy={y} r={Math.max(radius, 28)} fill="transparent" />
      <circle
        cx={x}
        cy={y}
        r={radius}
        fill="rgba(168,85,247,0.22)"
        stroke={selected ? "#e9d5ff" : "rgba(192,132,252,0.95)"}
        strokeWidth={strokeWidth}
        strokeDasharray="5 3"
      />
      <BindingLabel
        x={x}
        y={y}
        primary={binding.label}
        secondary={secondary}
      />
    </g>
  );
}

function ProgramShape({
  binding,
  videoWidth,
  videoHeight,
  selected,
  editMode,
  strokeWidth,
  open,
  onDragOn,
  onDragOff,
}: {
  binding: ProgramBinding;
  videoWidth: number;
  videoHeight: number;
  selected: boolean;
  editMode: boolean;
  strokeWidth: number;
  /** True when mode is open — play shows OFF point as next action. */
  open: boolean;
  onDragOn: (e: React.PointerEvent<SVGElement>) => void;
  onDragOff: (e: React.PointerEvent<SVGElement>) => void;
}) {
  const radius =
    (binding.radius ?? 0.06) * Math.min(videoWidth, videoHeight);
  const hitR = Math.max(radius, 28);
  const onX = binding.onX * videoWidth;
  const onY = binding.onY * videoHeight;
  const offX = binding.offX * videoWidth;
  const offY = binding.offY * videoHeight;
  const keyLabel = formatKeyLabel(binding.key);

  if (!editMode) {
    const nextIsOff = open;
    const x = nextIsOff ? offX : onX;
    const y = nextIsOff ? offY : onY;
    return (
      <g key={binding.id} style={{ pointerEvents: "none" }}>
        <circle
          cx={x}
          cy={y}
          r={radius}
          fill={nextIsOff ? "rgba(248,113,113,0.25)" : "rgba(52,211,153,0.25)"}
          stroke={nextIsOff ? "rgba(248,113,113,0.95)" : "rgba(52,211,153,0.95)"}
          strokeWidth={strokeWidth}
        />
        <BindingLabel
          x={x}
          y={y - 22}
          primary={binding.label}
          secondary={`${nextIsOff ? "OFF" : "ON"} · ${keyLabel}`}
        />
      </g>
    );
  }

  return (
    <g>
      <line
        x1={onX}
        y1={onY}
        x2={offX}
        y2={offY}
        stroke="rgba(52,211,153,0.35)"
        strokeWidth={2}
        strokeDasharray="6 4"
        style={{ pointerEvents: "none" }}
      />
      <g
        className="pointer-events-auto"
        style={{ cursor: "grab" }}
        onPointerDown={onDragOn}
      >
        <circle cx={onX} cy={onY} r={hitR} fill="transparent" />
        <circle
          cx={onX}
          cy={onY}
          r={radius}
          fill="rgba(52,211,153,0.25)"
          stroke={selected ? "#a7f3d0" : "rgba(52,211,153,0.95)"}
          strokeWidth={strokeWidth}
        />
        <BindingLabel
          x={onX}
          y={onY - 22}
          primary={binding.label}
          secondary={`ON · ${keyLabel}`}
        />
      </g>
      <g
        className="pointer-events-auto"
        style={{ cursor: "grab" }}
        onPointerDown={onDragOff}
      >
        <circle cx={offX} cy={offY} r={hitR} fill="transparent" />
        <circle
          cx={offX}
          cy={offY}
          r={radius}
          fill="rgba(248,113,113,0.25)"
          stroke={selected ? "#fecaca" : "rgba(248,113,113,0.95)"}
          strokeWidth={strokeWidth}
        />
        <BindingLabel
          x={offX}
          y={offY - 22}
          primary="Закрити"
          secondary={`OFF · ${keyLabel}`}
        />
      </g>
    </g>
  );
}

function AimShape({
  binding,
  videoWidth,
  videoHeight,
  selected,
  editMode,
  onPointerDownHandle,
}: {
  binding: AimBinding;
  videoWidth: number;
  videoHeight: number;
  selected: boolean;
  editMode: boolean;
  onPointerDownHandle: (e: React.PointerEvent<SVGElement>) => void;
}) {
  const rect = sectorRectPixels(binding.sector, videoWidth, videoHeight);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const handleR =
    (binding.radius ?? 0.06) * Math.min(videoWidth, videoHeight);
  const hitR = Math.max(handleR, 36);
  const dotR = Math.max(handleR * 0.45, 10);

  return (
    <g>
      {/* Visual only — does not steal clicks from markers underneath */}
      <rect
        x={rect.x}
        y={rect.y}
        width={rect.w}
        height={rect.h}
        fill="rgba(168,85,247,0.10)"
        stroke={selected ? "#e9d5ff" : "rgba(192,132,252,0.85)"}
        strokeWidth={selected ? 3 : 2}
        strokeDasharray="8 6"
        style={{ pointerEvents: "none" }}
      />
      {/* Draggable handle at sector center */}
      <g
        className={editMode ? "pointer-events-auto" : undefined}
        style={{ cursor: editMode ? "grab" : "default" }}
        onPointerDown={onPointerDownHandle}
      >
        <circle cx={cx} cy={cy} r={Math.max(hitR, 28)} fill="transparent" />
        <circle cx={cx} cy={cy} r={dotR} fill="rgba(192,132,252,0.95)" />
        <BindingLabel
          x={cx}
          y={cy - 22}
          primary={binding.label}
          secondary={`AIM · ${formatKeyLabel(resolveAimToggleKey(binding))}`}
        />
      </g>
    </g>
  );
}
