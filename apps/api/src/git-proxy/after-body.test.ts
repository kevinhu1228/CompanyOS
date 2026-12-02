import { expect, test } from 'bun:test';
import { afterBodyEnds } from './after-body';

test('afterBodyEnds runs its callback only after the client read the last byte', async () => {
  let ended = 0;
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>({ start: (c) => { push = c; } });
  const body = afterBodyEnds(source, () => { ended += 1; })!;
  const reader = body.getReader();
  push.enqueue(new TextEncoder().encode('0008NAK\n'));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('0008NAK\n');
  await Bun.sleep(0);
  expect(ended).toBe(0);
  push.enqueue(new TextEncoder().encode('ng refs/heads/x rejected\n'));
  push.close();
  await reader.read();
  expect((await reader.read()).done).toBe(true);
  expect(ended).toBe(1);
});

test('afterBodyEnds with no body runs its callback on the next tick', async () => {
  let ended = 0;
  expect(afterBodyEnds(null, () => { ended += 1; })).toBeNull();
  expect(ended).toBe(0);
  await Bun.sleep(0);
  expect(ended).toBe(1);
});
