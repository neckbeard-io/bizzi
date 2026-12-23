// Recording in the browser and handing it over as what the machine's recognizer takes: 16 kHz mono 16-bit PCM.
import { bytesToBase64 } from '@bizzi/client';
import type { VoiceStatus } from '@bizzi/protocol';

const RATE = 16_000;
/** The machine takes 5 minutes at most; stop just before. */
export const MAX_RECORDING_MS = 5 * 60_000 - 2000;
/** Below this peak there was no voice: a muted or wrong microphone. */
const SILENCE_PEAK = 0.004;

export function canRecord(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined';
}

export function floatToPcm16(samples: Float32Array): Uint8Array {
  const out = new DataView(new ArrayBuffer(samples.length * 2));
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]!));
    out.setInt16(i * 2, Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), true);
  }
  return new Uint8Array(out.buffer);
}

/** The average of every channel. */
export function mixDown(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0]!;
  const out = new Float32Array(channels[0]?.length ?? 0);
  for (const c of channels) for (let i = 0; i < out.length; i++) out[i]! += c[i]! / channels.length;
  return out;
}

export function isSilent(samples: Float32Array): boolean {
  return !samples.some((s) => Math.abs(s) > SILENCE_PEAK);
}

export interface Recording {
  /** Stop and get the audio; null when nothing was heard. Lets go of the microphone. */
  finish(): Promise<string | null>;
  cancel(): void;
}

export async function startRecording(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  const release = (): void => stream.getTracks().forEach((t) => t.stop());
  try {
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    const stopped = new Promise<void>((resolve) => recorder.addEventListener('stop', () => resolve(), { once: true }));
    recorder.addEventListener('dataavailable', (e) => chunks.push(e.data));
    recorder.start();
    const stop = (): void => {
      if (recorder.state !== 'inactive') recorder.stop();
    };
    return {
      async finish() {
        stop();
        await stopped;
        release();
        const encoded = await new Blob(chunks, { type: recorder.mimeType }).arrayBuffer();
        if (encoded.byteLength === 0) return null;
        // Decoding in a 16 kHz context resamples too.
        const audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(encoded);
        const mono = mixDown(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i)));
        return isSilent(mono) ? null : bytesToBase64(floatToPcm16(mono));
      },
      cancel() {
        stop();
        release();
      },
    };
  } catch (e) {
    release();
    throw e;
  }
}

/** What went wrong with the microphone, in words that say what to do. */
export function microphoneError(e: unknown): string {
  const name = e instanceof Error || e instanceof DOMException ? e.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return "bizzi isn't allowed to use the microphone. Allow it in this device's settings; if bizzi isn't listed there, update the app first.";
  if (name === 'NotFoundError') return 'No microphone found on this device.';
  if (name === 'NotReadableError') return 'The microphone is in use by another app.';
  return e instanceof Error ? e.message : String(e);
}

export function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1e6)} MB`;
}

export function downloadPercent(v: VoiceStatus): number {
  return v.sizeBytes > 0 ? Math.min(100, Math.floor(((v.receivedBytes ?? 0) / v.sizeBytes) * 100)) : 0;
}

export function elapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
