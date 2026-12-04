import { createPublicKey, verify } from 'node:crypto';

/** A webhook signed further than this from now is refused: a replay. */
const SIGNATURE_WINDOW_S = 5 * 60;

// replica-local: parsed Ed25519 keys by their base64, a pure cache.
const parsedKeys = new Map<string, ReturnType<typeof createPublicKey>>();

/**
 * Telnyx signs `<timestamp>|<raw body>` with the account's Ed25519 key
 * (headers `telnyx-signature-ed25519`, base64, and `telnyx-timestamp`, seconds).
 */
export function ed25519SignatureValid(
  rawBody: string,
  signature: string,
  timestamp: string,
  keyB64: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!keyB64 || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > SIGNATURE_WINDOW_S) return false;
  try {
    let key = parsedKeys.get(keyB64);
    if (!key) {
      const raw = Buffer.from(keyB64, 'base64');
      if (raw.length !== 32) return false;
      key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
      parsedKeys.set(keyB64, key);
    }
    return verify(null, Buffer.from(`${timestamp}|${rawBody}`), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
