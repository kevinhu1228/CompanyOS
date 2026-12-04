import { expect, test } from 'bun:test';
import { discoverTasks, type TaskTree } from './task-source';

test('large task trees select metadata without a paths-by-folders scan', async () => {
  const paths: string[] = [];
  const expected: string[] = [];
  for (let i = 0; i < 3000; i++) {
    const folder = `evals/task-${i}`;
    const metadata = ['task.toml', 'instruction.md', 'environment/Dockerfile', 'tests/Dockerfile', 'steps/first/instruction.md'];
    expected.push(...metadata.map(file => `${folder}/${file}`));
    paths.push(...metadata.map(file => `${folder}/${file}`));
    for (let j = 0; j < 10; j++) paths.push(`${folder}/data/${j}.bin`);
    paths.push(`${folder}/nested/task.toml`, `${folder}/nested/instruction.md`);
  }
  const stopped = new Error('selection captured');
  let selected: string[] = [];
  const tree: TaskTree = {
    list: async () => paths,
    listSized: async () => [],
    read: async () => { throw new Error('must prefetch before reading'); },
    prefetch: async files => { selected = files; throw stopped; },
  };
  const start = performance.now();
  await expect(discoverTasks(tree, 'evals', path => ({ kind: 'repo', path }))).rejects.toBe(stopped);
  const elapsed = performance.now() - start;
  expect(selected).toEqual(expected);
  // Generous bound: isolates selection, not Git, network, or task parsing.
  expect(elapsed).toBeLessThan(3000);
});
