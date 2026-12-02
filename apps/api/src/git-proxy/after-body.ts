/**
 * Run `onEnd` once the client has read the whole `body`: a receive-pack answer
 * streams the per-ref result after its headers, so a 2xx status alone does not
 * mean every ref landed. A body the client abandons never runs `onEnd`; a
 * missing body runs it on the next tick.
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
