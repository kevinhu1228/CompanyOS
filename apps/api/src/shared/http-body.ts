import type { Context } from 'hono';
import { normalizeJsonObject } from './json';

/**
 * The request's JSON body as a plain object.
 *
 * Returns `{}` when the body is missing, is not valid JSON, or parses to a
 * non-object value (`null`, an array, a string, a number, a boolean). Callers
 * read fields with `body.x` and validate each field; they never see `null`.
 */
export async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return {};
  }
  return normalizeJsonObject(parsed);
}

/**
 * The raw request body, or `null` when it exceeds `maxBytes`. KRTX-4473: the
 * trigger handler must verify an HMAC over the exact bytes, so it cannot let a
 * parser read them first - but it also must not buffer an unauthenticated
 * caller's chosen size. Reading stops at the cap and cancels the stream.
 */
export async function readBodyWithinCap(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    size += r.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(r.value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}
