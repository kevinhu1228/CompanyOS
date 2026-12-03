import { expect, mock, test } from 'bun:test';
import { qk } from './query-keys';

const realQuery = await import('@tanstack/react-query');
const invalidated: (readonly unknown[])[] = [];
const predicates = new Map<readonly unknown[], (q: { queryKey: readonly unknown[] }) => boolean>();
mock.module('@tanstack/react-query', () => ({
  ...realQuery,
  useQuery: (config: unknown) => config,
  useMutation: (config: unknown) => config,
  useQueryClient: () => ({
    invalidateQueries: async ({ queryKey, predicate }: { queryKey: readonly unknown[]; predicate?: (q: { queryKey: readonly unknown[] }) => boolean }) => {
      invalidated.push(queryKey);
      if (predicate) predicates.set(queryKey, predicate);
    },
  }),
}));
const { useArtifactFolderMutations, useArtifactFolders, useArtifacts } = await import('./use-artifacts');

test('root filters preserve previews while folder navigation never exposes previous cards', () => {
  const cards = [{ artifact_id: 'a1' }];
  const placeholder = (next: string | undefined, previous: string | undefined) => {
    const query = useArtifacts('p1', { folder_id: next }) as unknown as {
      placeholderData: (data: unknown, query: unknown) => unknown;
    };
    return query.placeholderData(cards, { queryKey: qk.project.artifactList('p1', JSON.stringify({ folder_id: previous })) });
  };
  expect(placeholder(undefined, 'root')).toBe(cards);
  expect(placeholder('root', undefined)).toBe(cards);
  expect(placeholder('folder-a', 'folder-a')).toBe(cards);
  expect(placeholder('folder-a', 'folder-b')).toBeUndefined();
  expect(placeholder('folder-a', 'root')).toBeUndefined();
  expect(placeholder('root', 'folder-a')).toBeUndefined();
});

test('folders fail closed: no project id, no request', () => {
  const config = (id: string | null) => useArtifactFolders(id) as unknown as { enabled: boolean };
  expect(config(null).enabled).toBe(false);
  expect(config('p1').enabled).toBe(true);
});

test('deleting a folder refreshes the App list too: its Apps move up one level', async () => {
  invalidated.length = 0;
  const remove = useArtifactFolderMutations('p1').remove as unknown as { onSuccess: () => Promise<unknown> };
  await remove.onSuccess();
  expect(invalidated).toContainEqual(qk.project.artifacts('p1'));
  expect(invalidated).toContainEqual(qk.project.apps('p1'));
  // The lists only: the Apps' access sessions sit under the key, and re-minting them reloads every preview.
  const [, refreshes] = [...predicates].find(([key]) => key.join() === qk.project.apps('p1').join()) ?? [];
  expect(refreshes?.({ queryKey: qk.project.spaceApps('p1', 's1') })).toBe(true);
  expect(refreshes?.({ queryKey: qk.project.appAccessSession('p1', 'a1') })).toBe(false);
});
