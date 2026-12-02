/**
 * Run `onEnd` once the upstream `body` has ended and its last chunk is handed
 * on: a receive-pack answer streams the per-ref result after its headers, so
 * a 2xx status alone does not mean every ref landed. A body that is cancelled
 * or errors never runs `onEnd`; a missing body runs it on the next tick.
 */
export function afterBodyEnds(
  body: ReadableStream<Uint8Array> | null,
  onEnd: () => void,
): ReadableStream<Uint8Array> | null {
  if (!body) {
    queueMicrotask(onEnd);
    return body;
  }
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush() {
        onEnd();
      },
    }),
  );
}
