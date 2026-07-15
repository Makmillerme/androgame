import type { AudioPacketMessage, AudioStreamStatus } from "@/types/androgame";

const OPUS_SAMPLE_RATE = 48000;
const OPUS_CHANNELS = 2;
/** Cap scheduling ahead to keep latency low under jitter. */
const MAX_QUEUE_AHEAD_SEC = 0.35;

/**
 * Play scrcpy Opus packets via WebCodecs AudioDecoder + AudioContext.
 * Soft-fails if AudioDecoder is unavailable.
 */
export function createAudioPlayer(options?: {
  onStatus?: (status: AudioStreamStatus) => void;
}) {
  let decoder: AudioDecoder | null = null;
  let audioCtx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let nextPlayTime = 0;
  let muted = false;
  let disposed = false;
  let configured = false;

  const report = (status: AudioStreamStatus) => {
    options?.onStatus?.(status);
  };

  const ensureContext = async () => {
    if (!audioCtx) {
      audioCtx = new AudioContext({ sampleRate: OPUS_SAMPLE_RATE });
      gain = audioCtx.createGain();
      gain.gain.value = muted ? 0 : 1;
      gain.connect(audioCtx.destination);
    }
    if (audioCtx.state === "suspended") {
      await audioCtx.resume();
    }
    return audioCtx;
  };

  const ensureDecoder = () => {
    if (typeof AudioDecoder === "undefined") {
      throw new Error("WebCodecs AudioDecoder недоступний");
    }
    if (decoder) return decoder;

    decoder = new AudioDecoder({
      output: (audioData) => {
        void playAudioData(audioData);
      },
      error: (error) => {
        console.error("[androgame:audio] decoder", error);
        report({
          state: "errored",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    });
    return decoder;
  };

  const playAudioData = async (audioData: AudioData) => {
    try {
      if (disposed) {
        audioData.close();
        return;
      }
      const ctx = await ensureContext();
      if (!gain || disposed) {
        audioData.close();
        return;
      }

      const channels = audioData.numberOfChannels;
      const frames = audioData.numberOfFrames;
      const rate = audioData.sampleRate || OPUS_SAMPLE_RATE;
      const buffer = ctx.createBuffer(channels, frames, rate);

      for (let ch = 0; ch < channels; ch += 1) {
        const plane = new Float32Array(frames);
        audioData.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
        buffer.copyToChannel(plane, ch);
      }
      audioData.close();

      // Drop backlog if we fell behind / jumped ahead.
      if (nextPlayTime - ctx.currentTime > MAX_QUEUE_AHEAD_SEC) {
        nextPlayTime = ctx.currentTime;
      }

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(gain);
      const startAt = Math.max(ctx.currentTime, nextPlayTime);
      src.start(startAt);
      nextPlayTime = startAt + buffer.duration;
    } catch (error) {
      try {
        audioData.close();
      } catch {
        /* ignore */
      }
      console.error("[androgame:audio] play", error);
    }
  };

  const configure = (description?: Uint8Array) => {
    const dec = ensureDecoder();
    const config: AudioDecoderConfig = {
      codec: "opus",
      sampleRate: OPUS_SAMPLE_RATE,
      numberOfChannels: OPUS_CHANNELS,
    };
    if (description && description.byteLength > 0) {
      config.description = description.slice().buffer;
    }
    dec.configure(config);
    configured = true;
  };

  return {
    async start() {
      if (disposed) return;
      await ensureContext();
      ensureDecoder();
      if (!configured) configure();
      report({ state: "playing", codec: "opus" });
    },

    setMuted(value: boolean) {
      muted = value;
      if (gain) gain.gain.value = muted ? 0 : 1;
    },

    isMuted() {
      return muted;
    },

    onPacket(packet: AudioPacketMessage) {
      if (disposed || !packet.data) return;
      try {
        const dec = ensureDecoder();
        const data =
          packet.data instanceof Uint8Array
            ? packet.data
            : new Uint8Array(packet.data);

        if (packet.packetType === "configuration") {
          configure(data);
          return;
        }

        if (!configured) configure();

        // Skip known Opus silence frames (3-byte) to save decode work.
        if (
          data.byteLength === 3 &&
          (data[0] === 0xfc || data[0] === 0xf8) &&
          data[1] === 0xff &&
          data[2] === 0xfe
        ) {
          return;
        }

        const chunk = new EncodedAudioChunk({
          type: "key",
          timestamp: packet.pts ? Number(BigInt(packet.pts)) : 0,
          data,
        });
        dec.decode(chunk);
      } catch (error) {
        console.error("[androgame:audio] packet", error);
      }
    },

    stop() {
      nextPlayTime = 0;
      try {
        decoder?.close();
      } catch {
        /* ignore */
      }
      decoder = null;
      configured = false;
      report({ state: "idle" });
    },

    dispose() {
      disposed = true;
      this.stop();
      void audioCtx?.close().catch(() => {});
      audioCtx = null;
      gain = null;
    },
  };
}

export type AudioPlayer = ReturnType<typeof createAudioPlayer>;
