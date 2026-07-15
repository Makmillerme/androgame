import type { WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";
import { ScrcpyVideoCodecId } from "@yume-chan/scrcpy";
import type { StreamStats, VideoPacketMessage } from "@/types/androgame";

/** HUD poll — 1s is enough; lower UI churn than 500ms. */
const UPDATE_INTERVAL_MS = 1000;
const BITRATE_WINDOW_MS = 1000;
const LATENCY_WINDOW_MS = 2000;
/** Sample pipeline latency every N data packets (not every NAL). */
const LATENCY_SAMPLE_EVERY = 4;
/** scrcpy PTS is microseconds; treat tiny values as already-ms. */
const PTS_US_THRESHOLD = 1000;

export function createStreamStatsTracker(
  onUpdate: (stats: StreamStats) => void,
) {
  let decoder: WebCodecsVideoDecoder | null = null;
  let width = 0;
  let height = 0;
  let codec = 0;
  let intervalId: ReturnType<typeof setInterval> | null = null;

  let lastFramesRendered = 0;
  let lastFramesSkipped = 0;
  let lastTickAt = Date.now();

  const byteSamples: { at: number; bytes: number }[] = [];
  const latencySamples: { at: number; latency: number }[] = [];
  const ptsDeltaSamples: { at: number; deltaMs: number }[] = [];
  const decodeSamples: { at: number; decode: number }[] = [];
  let packetOrdinal = 0;
  let lastPtsUs: number | null = null;
  let lastPacketAt = 0;

  const pruneSamples = <T extends { at: number }>(
    samples: T[],
    windowMs: number,
  ) => {
    const cutoff = Date.now() - windowMs;
    while (samples.length > 0 && samples[0].at < cutoff) {
      samples.shift();
    }
  };

  const sumBytes = () => {
    pruneSamples(byteSamples, BITRATE_WINDOW_MS);
    let sum = 0;
    for (const sample of byteSamples) sum += sample.bytes;
    return sum;
  };

  const avgLatency = () => {
    pruneSamples(latencySamples, LATENCY_WINDOW_MS);
    if (latencySamples.length === 0) return 0;
    let total = 0;
    for (const sample of latencySamples) total += sample.latency;
    return total / latencySamples.length;
  };

  /** Mean absolute deviation of PTS deltas from their median (transport jitter proxy). */
  const ptsJitter = () => {
    pruneSamples(ptsDeltaSamples, LATENCY_WINDOW_MS);
    if (ptsDeltaSamples.length < 2) return 0;
    const sorted = ptsDeltaSamples
      .map((s) => s.deltaMs)
      .sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median =
      sorted.length % 2 === 0
        ? (sorted[mid - 1] + sorted[mid]) / 2
        : sorted[mid];
    let mad = 0;
    for (const d of sorted) mad += Math.abs(d - median);
    return mad / sorted.length;
  };

  const avgDecode = () => {
    pruneSamples(decodeSamples, LATENCY_WINDOW_MS);
    if (decodeSamples.length === 0) return 0;
    let total = 0;
    for (const sample of decodeSamples) total += sample.decode;
    return total / decodeSamples.length;
  };

  const ptsToUs = (ptsStr: string): number | null => {
    try {
      const raw = Number(BigInt(ptsStr));
      if (!Number.isFinite(raw)) return null;
      return raw < PTS_US_THRESHOLD ? raw * 1000 : raw;
    } catch {
      return null;
    }
  };

  const emit = () => {
    const now = Date.now();
    const elapsedSec = Math.max((now - lastTickAt) / 1000, 0.001);

    let fps = 0;
    let droppedFrames = 0;
    if (decoder) {
      const rendered = decoder.framesRendered;
      const skipped = decoder.framesSkipped;
      fps = Math.max(0, (rendered - lastFramesRendered) / elapsedSec);
      droppedFrames = Math.max(0, skipped - lastFramesSkipped);

      // Receive→present estimate when decoder advances frames.
      if (rendered > lastFramesRendered && lastPacketAt > 0) {
        decodeSamples.push({
          at: now,
          decode: Math.max(0, Math.min(200, now - lastPacketAt)),
        });
      }

      lastFramesRendered = rendered;
      lastFramesSkipped = skipped;
    }

    lastTickAt = now;
    const bitrateMbps = (sumBytes() * 8) / BITRATE_WINDOW_MS / 1000;

    onUpdate({
      fps: Math.round(fps),
      droppedFrames: Math.round(droppedFrames),
      bitrateMbps: Math.round(bitrateMbps * 10) / 10,
      pipelineLatencyMs: Math.round(avgLatency()),
      ptsJitterMs: Math.round(ptsJitter() * 10) / 10,
      decodeMs: Math.round(avgDecode()),
      width,
      height,
      codec,
    });
  };

  return {
    setDecoder(nextDecoder: WebCodecsVideoDecoder | null) {
      decoder = nextDecoder;
      lastFramesRendered = nextDecoder?.framesRendered ?? 0;
      lastFramesSkipped = nextDecoder?.framesSkipped ?? 0;
      lastTickAt = Date.now();
      lastPacketAt = 0;
    },
    setMetadata(nextWidth: number, nextHeight: number, nextCodec: number) {
      width = nextWidth;
      height = nextHeight;
      codec = nextCodec;
    },
    onPacket(packet: VideoPacketMessage) {
      if (packet.packetType !== "data" || !packet.data) return;

      const bytes =
        packet.data instanceof Uint8Array
          ? packet.data.byteLength
          : (packet.data as ArrayBuffer).byteLength;

      const now = Date.now();
      lastPacketAt = now;
      byteSamples.push({ at: now, bytes });

      packetOrdinal += 1;
      if (packet.capturedAt && packetOrdinal % LATENCY_SAMPLE_EVERY === 0) {
        latencySamples.push({
          at: now,
          latency: Math.max(0, now - packet.capturedAt),
        });
      }

      if (packet.pts && packetOrdinal % LATENCY_SAMPLE_EVERY === 0) {
        const ptsUs = ptsToUs(packet.pts);
        if (ptsUs !== null) {
          if (lastPtsUs !== null) {
            const deltaUs = ptsUs - lastPtsUs;
            if (deltaUs > 0 && deltaUs < 200_000) {
              ptsDeltaSamples.push({ at: now, deltaMs: deltaUs / 1000 });
            }
          }
          lastPtsUs = ptsUs;
        }
      }
    },
    start() {
      if (intervalId) return;
      lastTickAt = Date.now();
      intervalId = setInterval(emit, UPDATE_INTERVAL_MS);
    },
    stop() {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    },
    dispose() {
      this.stop();
      decoder = null;
      byteSamples.length = 0;
      latencySamples.length = 0;
      ptsDeltaSamples.length = 0;
      decodeSamples.length = 0;
      lastPtsUs = null;
      lastPacketAt = 0;
    },
  };
}

export function codecLabel(codec: number): string {
  switch (codec) {
    case ScrcpyVideoCodecId.H264:
      return "H.264";
    case ScrcpyVideoCodecId.H265:
      return "H.265";
    case ScrcpyVideoCodecId.AV1:
      return "AV1";
    default:
      return `Codec ${codec}`;
  }
}

export type ConnectionQuality = "good" | "fair" | "poor";

/**
 * Connection quality for HUD.
 * Prefer latency; treat decoder skips as a ratio so a brief hitch or intentional
 * backpressure drop does not stick the indicator on red (thresholds >1 / >5
 * were far too sensitive for WebCodecs framesSkipped at 60–90 FPS).
 */
export function getConnectionQuality(stats: StreamStats): ConnectionQuality {
  const latency = stats.pipelineLatencyMs;
  const drops = stats.droppedFrames;
  const fps = Math.max(0, stats.fps);
  const produced = fps + drops;
  const dropRatio = produced > 0 ? drops / produced : 0;

  if (latency > 160 || dropRatio > 0.4 || drops > 40) {
    return "poor";
  }
  if (latency > 100 || dropRatio > 0.18 || drops > 18) {
    return "fair";
  }
  return "good";
}
