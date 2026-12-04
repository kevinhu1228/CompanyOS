/**
 * The audio of a phone call: Telnyx streams L16 (PCM16) at 16 kHz; the voice
 * relay and an agent's stream server take PCM16 little-endian at their own rate.
 */

/**
 * Telnyx's L16 media payloads are little-endian, measured on a live call
 * (2026-12-02): read as big-endian (RTP's RFC 3551 order), speech reached the
 * agent as noise.
 */
const TELNYX_L16_BIG_ENDIAN = false;

/** Telnyx L16 payload → PCM16 samples. */
export function fromTelnyx(bytes: Buffer): Int16Array {
  const out = new Int16Array(bytes.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = TELNYX_L16_BIG_ENDIAN ? bytes.readInt16BE(i * 2) : bytes.readInt16LE(i * 2);
  return out;
}

/** PCM16 samples → Telnyx L16 payload. */
export function toTelnyx(samples: Int16Array): Uint8Array {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    if (TELNYX_L16_BIG_ENDIAN) out.writeInt16BE(samples[i]!, i * 2);
    else out.writeInt16LE(samples[i]!, i * 2);
  }
  return out;
}

/** Linear-interpolation resampling of mono PCM16. Same rate: the samples as they are. */
export function resample(input: Int16Array, from: number, to: number): Int16Array {
  if (from === to || input.length === 0) return input;
  const outLength = Math.max(1, Math.round((input.length * to) / from));
  const out = new Int16Array(outLength);
  const step = from / to;
  for (let i = 0; i < outLength; i++) {
    const pos = i * step;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, input.length - 1);
    const frac = pos - left;
    out[i] = Math.round(input[Math.min(left, input.length - 1)]! * (1 - frac) + input[right]! * frac);
  }
  return out;
}
