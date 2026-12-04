import { expect, test } from 'bun:test';
import { beforeAnswerEnds } from './answer-end';

const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array | null | undefined) => (b ? new TextDecoder().decode(b) : '');

/** A body the test feeds by hand. */
function source() {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start: (c) => void (push = c) });
  return { stream, push: (s: string) => push.enqueue(bytes(s)), close: () => push.close() };
}

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += text(value);
  }
}

/** Yields to the event loop until `done()` holds; at most 100 turns. */
async function until(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn += 1) await Bun.sleep(0);
}

test('the client gets every byte, but the last 4 only after onEnd finished with the whole answer', async () => {
  const upstream = source();
  const seen: string[] = [];
  const recorded = Promise.withResolvers<void>();
  const body = beforeAnswerEnds(upstream.stream, async (answer) => {
    seen.push(text(answer));
    await recorded.promise;
  })!;
  const reader = body.getReader();
  upstream.push('000eunpack ok\n');
  expect(text((await reader.read()).value)).toBe('000eunpack');
  upstream.push('0014ok refs/heads/x\n0000');
  upstream.close();
  expect(text((await reader.read()).value)).toBe(' ok\n0014ok refs/heads/x\n');
  // The flush-pkt waits for onEnd.
  let delivered = false;
  const last = reader.read().then((read) => {
    delivered = true;
    return read;
  });
  await until(() => seen.length > 0);
  expect(seen).toEqual(['000eunpack ok\n0014ok refs/heads/x\n0000']);
  await Bun.sleep(1);
  expect(delivered).toBe(false);
  recorded.resolve();
  expect(text((await last).value)).toBe('0000');
  expect((await reader.read()).done).toBe(true);
});

test('chunks shorter than the held bytes arrive whole and in order', async () => {
  const upstream = source();
  let copy = '';
  const body = beforeAnswerEnds(upstream.stream, async (answer) => void (copy = text(answer)))!;
  for (const piece of ['00', '0', 'eunpack ok\n', '00', '00']) upstream.push(piece);
  upstream.close();
  expect(await readAll(body.getReader())).toBe('000eunpack ok\n0000');
  expect(copy).toBe('000eunpack ok\n0000');
});

test('an answer longer than maxBytes reaches the client whole; onEnd gets null', async () => {
  const upstream = source();
  const answers: Array<Uint8Array | null> = [];
  const body = beforeAnswerEnds(upstream.stream, async (answer) => void answers.push(answer), { maxBytes: 8, waitMs: 1_000 })!;
  upstream.push('0009abcde');
  upstream.push('0000');
  upstream.close();
  expect(await readAll(body.getReader())).toBe('0009abcde0000');
  expect(answers).toEqual([null]);
});

test('an onEnd that does not finish in waitMs, or rejects, still lets the answer end', async () => {
  for (const onEnd of [() => new Promise<void>(() => {}), async () => Promise.reject(new Error('the record failed'))]) {
    const upstream = source();
    const body = beforeAnswerEnds(upstream.stream, onEnd, { maxBytes: 1024, waitMs: 1 })!;
    upstream.push('000eunpack ok\n0000');
    upstream.close();
    expect(await readAll(body.getReader())).toBe('000eunpack ok\n0000');
  }
});

test('no body: nothing runs', async () => {
  let ran = 0;
  expect(beforeAnswerEnds(null, async () => void (ran += 1))).toBeNull();
  await Bun.sleep(0);
  expect(ran).toBe(0);
});
