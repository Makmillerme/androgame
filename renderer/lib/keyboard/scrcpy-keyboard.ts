import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
} from "@yume-chan/scrcpy";

const SPECIAL_KEY_CODES: Record<string, number> = {
  Backspace: AndroidKeyCode.Backspace,
  Enter: AndroidKeyCode.Enter,
  NumpadEnter: AndroidKeyCode.NumpadEnter,
  Delete: AndroidKeyCode.Delete,
  Tab: AndroidKeyCode.Tab,
  Escape: AndroidKeyCode.Escape,
  ArrowUp: AndroidKeyCode.ArrowUp,
  ArrowDown: AndroidKeyCode.ArrowDown,
  ArrowLeft: AndroidKeyCode.ArrowLeft,
  ArrowRight: AndroidKeyCode.ArrowRight,
  Home: AndroidKeyCode.Home,
  End: AndroidKeyCode.End,
  PageUp: AndroidKeyCode.PageUp,
  PageDown: AndroidKeyCode.PageDown,
};

export function getKeyboardMetaState(event: KeyboardEvent): number {
  let meta = AndroidKeyEventMeta.None;
  if (event.shiftKey) meta |= AndroidKeyEventMeta.Shift;
  if (event.ctrlKey) meta |= AndroidKeyEventMeta.Ctrl;
  if (event.altKey) meta |= AndroidKeyEventMeta.Alt;
  if (event.metaKey) meta |= AndroidKeyEventMeta.Meta;
  return meta;
}

export interface KeyboardInjectHandlers {
  injectText: (text: string) => void;
  injectKeyCode: (
    action: number,
    keyCode: number,
    metaState: number,
    repeat: number,
  ) => void;
}

/**
 * Maps browser keyboard events to scrcpy control messages.
 * Printable characters use injectText(event.key) so the OS keyboard layout
 * (Ukrainian, etc.) is respected. Non-ASCII Unicode is pasted via device
 * clipboard in main (scrcpy inject_text is ASCII-only). Special keys use injectKeyCode.
 */
export function handleScrcpyKeyboardEvent(
  event: KeyboardEvent,
  handlers: KeyboardInjectHandlers,
  phase: "keydown" | "keyup",
): boolean {
  if (event.isComposing) return false;

  const metaState = getKeyboardMetaState(event);
  const repeat = event.repeat ? 1 : 0;
  const specialKeyCode = SPECIAL_KEY_CODES[event.code];

  if (specialKeyCode !== undefined) {
    if (phase === "keydown") {
      handlers.injectKeyCode(
        AndroidKeyEventAction.Down,
        specialKeyCode,
        metaState,
        repeat,
      );
    } else {
      handlers.injectKeyCode(
        AndroidKeyEventAction.Up,
        specialKeyCode,
        metaState,
        0,
      );
    }
    return true;
  }

  if (phase === "keyup") return false;

  if (event.ctrlKey || event.altKey || event.metaKey) {
    return false;
  }

  if (event.key.length === 1) {
    handlers.injectText(event.key);
    return true;
  }

  return false;
}
