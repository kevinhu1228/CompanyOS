import { joinChunks } from '../shared/join-chunks';

/** The longest receive-pack answer copied for `onEnd`: a report and progress lines are a few KB. */
export const ANSWER_COPY_MAX_BYTES = 1024 * 1024;
/** How long the client's last bytes wait for `onEnd`. */
export const ANSWER_END_WAIT_MS = 5_000;
/** A receive-pack answer ends with a flush-pkt (`0000`): the bytes held back. */
const HELD_BYTES = 4;

/**
 * Pass the upstream's receive-pack answer to the client unchanged, and run
 * `onEnd` with a copy of the whole answer once the upstream ended it, BEFORE
 * the client gets the last 4 bytes. Those bytes are the flush-pkt that ends
 * every answer, and git waits for it, so the push returns only after `onEnd`
 * finished: a session's next request (`kortix cr open`) reads what `onEnd`
 * recorded. The per-ref result comes after the 2xx status, so only the
 * answer says which refs landed.
 *
 * `onEnd` gets null when the answer is longer than `maxBytes` (not copied
 * whole). The client waits for it at most `waitMs`; past that it gets its
 * last bytes and `onEnd` finishes on its own. A rejection of `onEnd` is
 * ignored. A body that is cancelled or errors never runs `onEnd`; no body
 * runs nothing.
 */
export function beforeAnswerEnds(
  body: ReadableStream<Uint8Array> | null,
  onEnd: (answer: Uint8Array | null) => Promise<unknown>,
  limits: { maxBytes: number; waitMs: number } = { maxBytes: ANSWER_COPY_MAX_BYTES, waitMs: ANSWER_END_WAIT_MS },
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const copy: Uint8Array[] = [];
  let copied = 0;
  let whole = true;
  let held: Uint8Array = new Uint8Array(0);
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (whole && copied + chunk.length <= limits.maxBytes) {
          copy.push(chunk);
          copied += chunk.length;
        } else {
          whole = false;
          copy.length = 0;
        }
        const pending = held.length === 0 ? chunk : Buffer.concat([held, chunk]);
        const cut = Math.max(0, pending.length - HELD_BYTES);
        if (cut > 0) controller.enqueue(pending.subarray(0, cut));
        held = pending.slice(cut);
      },
      async flush(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, limits.waitMs);
        });
        const ran = Promise.resolve()
          .then(() => onEnd(whole ? joinChunks(copy, copied) : null))
          .catch(() => undefined);
        try {
          await Promise.race([ran, waited]);
        } finally {
          clearTimeout(timer);
        }
        if (held.length > 0) controller.enqueue(held);
      },
    }),
  );
}
