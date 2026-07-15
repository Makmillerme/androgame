import type { ScrollInjectMessage } from "@/types/androgame";
import { mapPointerToVideo } from "@/lib/stream/pointer-map";

/** Match scrcpy desktop SDL wheel units (client divides by 16 on wire). */
export function wheelDeltaToScrcpyScroll(
  deltaX: number,
  deltaY: number,
  deltaMode: number,
): { scrollX: number; scrollY: number } {
  let dx = deltaX;
  let dy = deltaY;

  if (deltaMode === 1) {
    // DOM_DELTA_LINE — one line ≈ one SDL wheel unit.
  } else if (deltaMode === 2) {
    // DOM_DELTA_PAGE
    dx *= 3;
    dy *= 3;
  } else {
    // DOM_DELTA_PIXEL — ~100 px per notch on Windows.
    dx /= 100;
    dy /= 100;
  }

  return {
    scrollX: Math.max(-16, Math.min(16, dx)),
    scrollY: Math.max(-16, Math.min(16, dy)),
  };
}

export function buildScrollInjectFromWheel(
  event: WheelEvent,
  rect: DOMRect,
  videoWidth: number,
  videoHeight: number,
  options?: { invertY?: boolean },
): ScrollInjectMessage | null {
  const mapped = mapPointerToVideo(
    event.clientX,
    event.clientY,
    rect,
    videoWidth,
    videoHeight,
  );
  if (!mapped?.inside) return null;

  let { scrollX, scrollY } = wheelDeltaToScrcpyScroll(
    event.deltaX,
    event.deltaY,
    event.deltaMode,
  );
  if (options?.invertY) {
    scrollY = -scrollY;
  }
  if (scrollX === 0 && scrollY === 0) return null;

  return {
    pointerX: mapped.pointerX,
    pointerY: mapped.pointerY,
    scrollX,
    scrollY,
    buttons: 0,
  };
}
