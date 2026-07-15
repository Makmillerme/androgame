/**
 * Map DOM pointer coordinates to scrcpy video pixel space (letterboxed object-contain).
 */
export function mapPointerToVideo(
  clientX: number,
  clientY: number,
  rect: DOMRect,
  videoWidth: number,
  videoHeight: number,
) {
  if (videoWidth <= 0 || videoHeight <= 0) return null;

  const containerAspect = rect.width / rect.height;
  const videoAspect = videoWidth / videoHeight;

  let renderWidth: number;
  let renderHeight: number;
  let offsetX: number;
  let offsetY: number;

  if (videoAspect > containerAspect) {
    renderWidth = rect.width;
    renderHeight = rect.width / videoAspect;
    offsetX = 0;
    offsetY = (rect.height - renderHeight) / 2;
  } else {
    renderHeight = rect.height;
    renderWidth = rect.height * videoAspect;
    offsetX = (rect.width - renderWidth) / 2;
    offsetY = 0;
  }

  const x = clientX - rect.left - offsetX;
  const y = clientY - rect.top - offsetY;

  const clampedX = Math.min(Math.max(x, 0), renderWidth);
  const clampedY = Math.min(Math.max(y, 0), renderHeight);

  return {
    pointerX: (clampedX / renderWidth) * videoWidth,
    pointerY: (clampedY / renderHeight) * videoHeight,
    inside:
      x >= 0 && y >= 0 && x <= renderWidth && y <= renderHeight,
  };
}
