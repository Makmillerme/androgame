"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import {
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyVideoCodecId,
} from "@yume-chan/scrcpy";
import {
  BitmapVideoFrameRenderer,
  WebCodecsVideoDecoder,
  WebGLVideoFrameRenderer,
} from "@yume-chan/scrcpy-decoder-webcodecs";
import type { VideoMetadata, VideoPacketMessage, StreamStats } from "@/types/androgame";
import { handleScrcpyKeyboardEvent } from "@/lib/keyboard/scrcpy-keyboard";
import { createStreamStatsTracker } from "@/lib/stats/stream-stats";
import { createAudioPlayer } from "@/lib/stream/audio-player";
import { describeError, notifyError } from "@/lib/notify";
import { mapPointerToVideo } from "@/lib/stream/pointer-map";
import { buildScrollInjectFromWheel } from "@/lib/stream/wheel-scroll";
import { toast } from "sonner";

interface VideoCanvasProps {
  className?: string;
  onStats?: (stats: StreamStats) => void;
  /**
   * When false, physical keyboard events are NOT forwarded as text/keycodes to
   * the device. Used while keymap (gamepad) mode is active so that WASD and
   * action keys drive touch injection instead of typing.
   */
  keyboardEnabled?: boolean;
  /**
   * When false, mouse/pointer events are NOT forwarded as touch inject.
   * Disabled in keymap PLAY mode so aim + key bindings own input.
   */
  pointerEnabled?: boolean;
  /** Fallback size for pointer mapping before first decoder frame (session dims). */
  knownWidth?: number;
  knownHeight?: number;
  /** Global wheel scroll invert from settings. */
  wheelInvertY?: boolean;
  /** Receives the video interaction container (pointer-lock target for aim). */
  lockContainerRef?: React.MutableRefObject<HTMLDivElement | null>;
}

function createRenderer() {
  if (WebGLVideoFrameRenderer.isSupported) {
    const renderer = new WebGLVideoFrameRenderer();
    return { renderer, element: renderer.canvas as HTMLCanvasElement };
  }

  const renderer = new BitmapVideoFrameRenderer();
  return { renderer, element: renderer.canvas as HTMLCanvasElement };
}

export function VideoCanvas({
  className,
  onStats,
  keyboardEnabled = true,
  pointerEnabled = true,
  knownWidth = 0,
  knownHeight = 0,
  wheelInvertY = false,
  lockContainerRef,
}: VideoCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mouseCleanupRef = useRef<(() => void) | null>(null);
  const videoSizeRef = useRef({ width: 0, height: 0 });
  const pointerActiveRef = useRef(false);
  const lastPointerClientRef = useRef({ x: 0, y: 0 });
  const pointerEnabledRef = useRef(pointerEnabled);
  const wheelInvertYRef = useRef(wheelInvertY);
  const onStatsRef = useRef(onStats);
  const sendTouchRef = useRef<
    (
      action: number,
      clientX: number,
      clientY: number,
      pressure: number,
      buttons: number,
    ) => void
  >(() => {});
  const [status, setStatus] = useState("Waiting for stream...");
  const [keyboardFocused, setKeyboardFocused] = useState(false);

  useEffect(() => {
    onStatsRef.current = onStats;
  }, [onStats]);

  useEffect(() => {
    wheelInvertYRef.current = wheelInvertY;
  }, [wheelInvertY]);

  useEffect(() => {
    pointerEnabledRef.current = pointerEnabled;
    if (!pointerEnabled && pointerActiveRef.current) {
      // Mode change / aim lock must not leave a sticky Finger Down on device.
      pointerActiveRef.current = false;
      const { x, y } = lastPointerClientRef.current;
      sendTouchRef.current(AndroidMotionEventAction.Up, x, y, 0, 0);
    }
  }, [pointerEnabled]);

  // Keep pointer mapping alive across reconnect before decoder metadata arrives.
  useEffect(() => {
    if (knownWidth > 0 && knownHeight > 0) {
      const current = videoSizeRef.current;
      if (current.width <= 0 || current.height <= 0) {
        videoSizeRef.current = { width: knownWidth, height: knownHeight };
      }
    }
  }, [knownWidth, knownHeight]);

  const updateVideoSize = useCallback((width: number, height: number) => {
    if (width > 0 && height > 0) {
      videoSizeRef.current = { width, height };
    }
  }, []);

  const sendTouch = useCallback(
    (
      action: number,
      clientX: number,
      clientY: number,
      pressure: number,
      buttons: number,
    ) => {
      const container = containerRef.current;
      if (!container || !window.androgame) return;

      const { width, height } = videoSizeRef.current;
      const mapped = mapPointerToVideo(
        clientX,
        clientY,
        container.getBoundingClientRect(),
        width,
        height,
      );
      if (!mapped) {
        notifyError(
          "touch-map",
          "Розмір відео ще не готовий — зачекайте кілька секунд",
          3000,
        );
        return;
      }

      void window.androgame.control
        .injectTouch({
          action,
          pointerX: mapped.pointerX,
          pointerY: mapped.pointerY,
          pressure,
          actionButton: AndroidMotionEventButton.Primary,
          buttons,
        })
        .catch((error) => {
          notifyError(
            "inject-touch",
            describeError(error, "Не вдалося надіслати дотик на пристрій"),
            4000,
            error,
          );
        });
    },
    [],
  );

  useEffect(() => {
    sendTouchRef.current = sendTouch;
  }, [sendTouch]);

  // Attach native mouse listeners when the DOM node mounts (ref callback).
  // Avoids the useEffect race where containerRef is still null and listeners never attach.
  const assignContainerRef = useCallback(
    (node: HTMLDivElement | null) => {
      mouseCleanupRef.current?.();
      mouseCleanupRef.current = null;

      containerRef.current = node;
      if (lockContainerRef) {
        lockContainerRef.current = node;
      }

      if (!node) return;

      const onMouseDown = (event: MouseEvent) => {
        if (!pointerEnabledRef.current || !window.androgame) return;
        if (event.button !== 0) return;

        const { width, height } = videoSizeRef.current;
        const mapped = mapPointerToVideo(
          event.clientX,
          event.clientY,
          node.getBoundingClientRect(),
          width,
          height,
        );
        if (!mapped?.inside) return;

        event.preventDefault();
        event.stopPropagation();
        node.focus({ preventScroll: true });
        pointerActiveRef.current = true;
        lastPointerClientRef.current = { x: event.clientX, y: event.clientY };
        sendTouch(
          AndroidMotionEventAction.Down,
          event.clientX,
          event.clientY,
          1,
          AndroidMotionEventButton.Primary,
        );
      };

      const onMouseMove = (event: MouseEvent) => {
        if (!pointerEnabledRef.current || !pointerActiveRef.current) return;
        lastPointerClientRef.current = { x: event.clientX, y: event.clientY };
        sendTouch(
          AndroidMotionEventAction.Move,
          event.clientX,
          event.clientY,
          1,
          AndroidMotionEventButton.Primary,
        );
      };

      const onMouseUp = (event: MouseEvent) => {
        if (!pointerActiveRef.current) return;
        pointerActiveRef.current = false;
        lastPointerClientRef.current = { x: event.clientX, y: event.clientY };
        sendTouch(
          AndroidMotionEventAction.Up,
          event.clientX,
          event.clientY,
          0,
          0,
        );
      };

      const onWheel = (event: WheelEvent) => {
        if (!pointerEnabledRef.current || !window.androgame?.control.injectScroll) {
          return;
        }

        const { width, height } = videoSizeRef.current;
        const message = buildScrollInjectFromWheel(
          event,
          node.getBoundingClientRect(),
          width,
          height,
          { invertY: wheelInvertYRef.current },
        );
        if (!message) return;

        event.preventDefault();
        event.stopPropagation();
        void window.androgame.control.injectScroll(message).catch((error) => {
          notifyError(
            "inject-scroll",
            describeError(error, "Не вдалося прокрутити екран пристрою"),
            4000,
            error,
          );
        });
      };

      node.addEventListener("mousedown", onMouseDown);
      node.addEventListener("wheel", onWheel, { passive: false });
      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);

      mouseCleanupRef.current = () => {
        if (pointerActiveRef.current) {
          pointerActiveRef.current = false;
          const { x, y } = lastPointerClientRef.current;
          sendTouch(AndroidMotionEventAction.Up, x, y, 0, 0);
        }
        node.removeEventListener("mousedown", onMouseDown);
        node.removeEventListener("wheel", onWheel);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
      };
    },
    [lockContainerRef, sendTouch],
  );

  useEffect(() => {
    if (!window.androgame) {
      setStatus("Launch AndroGame via Electron (`npm run dev`).");
      return;
    }

    let disposed = false;
    let sizeDispose: (() => void) | null = null;
    let streamClosed = false;
    let streamController: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | null =
      null;
    let packetStream: ReadableStream<ScrcpyMediaStreamPacket> | null = null;
    let decoder: WebCodecsVideoDecoder | null = null;
    const statsTracker = createStreamStatsTracker((stats) => {
      onStatsRef.current?.(stats);
    });

    const createPacketStream = () => {
      streamClosed = false;
      packetStream = new ReadableStream<ScrcpyMediaStreamPacket>({
        start(controller) {
          streamController = controller;
        },
      });
    };

    const closePacketStream = () => {
      if (streamClosed || !streamController) return;
      streamClosed = true;
      try {
        streamController.close();
      } catch {
        // Stream may already be closing/closed during reconnect.
      }
      streamController = null;
    };

    createPacketStream();

    const teardownDecoder = () => {
      statsTracker.setDecoder(null);
      statsTracker.stop();
      sizeDispose?.();
      sizeDispose = null;
      closePacketStream();
      createPacketStream();
      decoder = null;
    };

    const startDecoder = (metadata: VideoMetadata) => {
      if (disposed) return;

      updateVideoSize(metadata.width, metadata.height);
      statsTracker.setMetadata(metadata.width, metadata.height, metadata.codec);

      const container = containerRef.current;
      if (!container) {
        setStatus("Video container not ready");
        return;
      }

      try {
        if (!WebCodecsVideoDecoder.isSupported) {
          setStatus("WebCodecs is not supported");
          return;
        }

        teardownDecoder();

        container.replaceChildren();
        const { renderer, element } = createRenderer();
        element.className = "h-full w-full object-contain pointer-events-none";
        container.appendChild(element);

        const codec: ScrcpyVideoCodecId =
          (metadata.codec as ScrcpyVideoCodecId | undefined) ??
          ScrcpyVideoCodecId.H264;

        decoder = new WebCodecsVideoDecoder({ codec, renderer });
        statsTracker.setDecoder(decoder);
        statsTracker.start();
        sizeDispose = decoder.sizeChanged(({ width, height }) => {
          updateVideoSize(width, height);
          statsTracker.setMetadata(width, height, codec);
        });

        void packetStream!.pipeTo(decoder.writable).catch((error) => {
          if (!disposed) {
            setStatus(error instanceof Error ? error.message : "Decode error");
          }
        });

        setStatus("Streaming");
        containerRef.current?.focus({ preventScroll: true });
      } catch (error) {
        if (!disposed) {
          setStatus(error instanceof Error ? error.message : "Decoder init failed");
        }
      }
    };

    const enqueuePacket = (packet: VideoPacketMessage) => {
      if (streamClosed || !streamController || !packet.data) return;

      const data =
        packet.data instanceof Uint8Array
          ? packet.data
          : new Uint8Array(packet.data);

      const mediaPacket: ScrcpyMediaStreamPacket =
        packet.packetType === "configuration"
          ? { type: "configuration", data }
          : {
              type: "data",
              keyframe: packet.keyframe,
              pts: packet.pts ? BigInt(packet.pts) : undefined,
              data,
            };

      try {
        streamController.enqueue(mediaPacket);
        statsTracker.onPacket(packet);
      } catch {
        // Packet arrived while stream is closing during reconnect.
      }
    };

    const disposeMetadata = window.androgame.session.onVideoMetadata(
      (metadata) => {
        if (disposed) return;
        startDecoder(metadata);
      },
    );

    const disposePacket = window.androgame.session.onVideoPacket((packet) => {
      if (disposed) return;
      enqueuePacket(packet);
    });

    const disposePacketBatch =
      typeof window.androgame.session.onVideoPacketBatch === "function"
        ? window.androgame.session.onVideoPacketBatch((batch) => {
            if (disposed) return;
            for (const packet of batch.packets) {
              enqueuePacket(packet);
            }
          })
        : () => {};

    const disposeSize = window.androgame.session.onVideoSize(
      ({ width, height }) => {
        if (disposed) return;
        updateVideoSize(width, height);
      },
    );

    const disposeEnd = window.androgame.session.onVideoEnd(() => {
      closePacketStream();
      if (!disposed) setStatus("Reconnecting...");
    });

    const disposeError = window.androgame.session.onVideoError((message) => {
      if (!disposed) setStatus(message);
    });

    const audioPlayer = createAudioPlayer({
      onStatus: (status) => {
        if (disposed) return;
        if (status.state === "errored") {
          toast.message(
            status.message
              ? `Звук: ${status.message}`
              : "Звук з телефону недоступний",
          );
        }
      },
    });

    const disposeAudioBatch =
      typeof window.androgame.session.onAudioPacketBatch === "function"
        ? window.androgame.session.onAudioPacketBatch((batch) => {
            if (disposed) return;
            for (const packet of batch.packets) {
              audioPlayer.onPacket(packet);
            }
          })
        : () => {};

    const disposeAudioEnd =
      typeof window.androgame.session.onAudioEnd === "function"
        ? window.androgame.session.onAudioEnd(() => {
            audioPlayer.stop();
          })
        : () => {};

    const disposeAudioStatus =
      typeof window.androgame.session.onAudioStatus === "function"
        ? window.androgame.session.onAudioStatus((status) => {
            if (disposed) return;
            if (status.state === "playing") {
              void audioPlayer.start();
            } else if (status.state === "idle") {
              audioPlayer.stop();
            } else if (status.state === "disabled") {
              audioPlayer.stop();
              toast.message("Звук з телефону недоступний на цьому пристрої");
            } else if (status.state === "errored") {
              audioPlayer.stop();
              toast.message(
                status.message
                  ? `Звук: ${status.message}`
                  : "Помилка ініціалізації звуку",
              );
            }
          })
        : () => {};

    void window.androgame.session.subscribeVideo().catch((error) => {
      if (!disposed) {
        setStatus(error instanceof Error ? error.message : "Subscribe failed");
      }
    });

    if (typeof window.androgame.session.subscribeAudio === "function") {
      void window.androgame.session.subscribeAudio().catch((error) => {
        if (!disposed) {
          toast.message(
            describeError(error, "Не вдалося підписатися на звук"),
          );
        }
      });
    }

    void window.androgame.session.status().then((status) => {
      if (disposed || !status.connected) return;
      if (status.width > 0 && status.height > 0) {
        updateVideoSize(status.width, status.height);
      }
    });

    return () => {
      disposed = true;
      disposeMetadata();
      disposePacket();
      disposePacketBatch();
      disposeSize();
      disposeEnd();
      disposeError();
      disposeAudioBatch();
      disposeAudioEnd();
      disposeAudioStatus();
      audioPlayer.dispose();
      teardownDecoder();
      statsTracker.dispose();
    };
  }, [updateVideoSize]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !window.androgame) return;
    if (!keyboardEnabled) {
      setKeyboardFocused(false);
      return;
    }

    if (
      typeof window.androgame.control.injectText !== "function" ||
      typeof window.androgame.control.injectKeyCode !== "function"
    ) {
      setStatus("Restart AndroGame (preload out of date)");
      return;
    }

    const handlers = {
      injectText: (text: string) => {
        void window.androgame.control.injectText(text).catch((error) => {
          notifyError(
            "inject-text",
            describeError(error, "Не вдалося надіслати текст на пристрій"),
            4000,
            error,
          );
        });
      },
      injectKeyCode: (
        action: number,
        keyCode: number,
        metaState: number,
        repeat: number,
      ) => {
        void window.androgame.control
          .injectKeyCode({ action, keyCode, metaState, repeat })
          .catch((error) => {
            notifyError(
              "inject-key",
              describeError(error, "Не вдалося надіслати клавішу на пристрій"),
              4000,
              error,
            );
          });
      },
    };

    const isTypingTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target.isContentEditable
      );
    };

    const videoHasFocus = () => {
      const active = document.activeElement;
      return active === container || container.contains(active);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (!videoHasFocus()) return;
      if (handleScrcpyKeyboardEvent(event, handlers, "keydown")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      if (!videoHasFocus()) return;
      if (handleScrcpyKeyboardEvent(event, handlers, "keyup")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onCompositionEnd = (event: CompositionEvent) => {
      if (!event.data) return;
      handlers.injectText(event.data);
      event.preventDefault();
      event.stopPropagation();
    };

    const onFocus = () => setKeyboardFocused(true);
    const onBlur = () => setKeyboardFocused(false);

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    container.addEventListener("compositionend", onCompositionEnd);
    container.addEventListener("focus", onFocus);
    container.addEventListener("blur", onBlur);

    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      container.removeEventListener("compositionend", onCompositionEnd);
      container.removeEventListener("focus", onFocus);
      container.removeEventListener("blur", onBlur);
    };
  }, [keyboardEnabled]);

  return (
    <div className={`relative flex h-full w-full flex-col ${className ?? ""}`}>
      <div
        ref={assignContainerRef}
        data-androgame-video
        tabIndex={-1}
        className="flex h-full min-h-0 w-full flex-1 cursor-default touch-none items-center justify-center bg-black outline-none"
      />
      <div className="pointer-events-none absolute left-3 top-3 flex flex-col gap-1">
        <div className="rounded-md bg-black/60 px-2 py-1 text-xs text-white">
          {status}
        </div>
        {keyboardFocused && status === "Streaming" && (
          <div className="rounded-md bg-black/60 px-2 py-1 text-xs text-white/80">
            Keyboard active — layout follows your OS
          </div>
        )}
      </div>
    </div>
  );
}
