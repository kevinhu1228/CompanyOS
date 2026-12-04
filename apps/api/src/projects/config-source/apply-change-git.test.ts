/**
 * `applyConfigChange` on a workspace git serves (the flag `config_volume`
 * off): it calls the git writer and nothing else, so the commit is the one
 * the git writer makes today, and a moved head answers the writer's
 * `head_moved`. The volume path is covered by
 * src/__tests__/integration-config-change-apply.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import type { Actor } from '../../iam/actor';
import { SEED, commitObject, upstreamFile, upstreamTip, useGitStoreFixtures } from './__tests__/git-store-fixture';
import { applyConfigChange } from './apply-change';
import { configWriterFor } from './index';

const { fixture } = useGitStoreFixtures();
const PERSON: Actor = { userId: 'user-synthetic-1', accountId: 'account-synthetic-1', credential: { kind: 'jwt' }, ctx: {} };
/** A row that carries `metadata` with the flag off: the store choice reads no database. */
const flagOff = <T extends object>(project: T) => ({ ...project, metadata: {} });

describe('applyConfigChange, git store', () => {
  test('the commit equals the one the git writer makes today', async () => {
    const viaChange = await fixture();
    const viaWriter = await fixture();
    const base = await upstreamTip(viaChange);
    expect(await upstreamTip(viaWriter)).toBe(base);
    const files = [{ path: 'agents/worker.md', content: 'You are the worker, v3.\n' }, { path: 'agents/new.md', content: 'New.\n' }];

    const result = await applyConfigChange(PERSON, flagOff(viaChange.project), { files, removes: ['skills/notes/SKILL.md'], base, message: 'edit worker' });
    const written = await configWriterFor(viaWriter.project).applyChange({
      files,
      removes: ['skills/notes/SKILL.md'],
      base,
      author: { kind: 'person', id: PERSON.userId, label: 'Kortix' },
      message: 'edit worker',
    });

    expect(result.status).toBe('applied');
    expect(written.status).toBe('applied');
    if (result.status !== 'applied' || written.status !== 'applied') return;
    expect(result.version.id).toBe(written.version.id);
    expect(await commitObject(viaChange, result.version.id)).toBe(await commitObject(viaWriter, written.version.id));
    expect(result.version).toMatchObject({ author: { kind: 'person', id: PERSON.userId, label: 'Kortix' }, message: 'edit worker' });
  });

  test('a moved head answers the git writer\'s head_moved and saves nothing', async () => {
    const f = await fixture();
    const base = await upstreamTip(f);
    await f.push({ 'agents/worker.md': 'Pushed from a laptop.\n' }, 'laptop edit');
    const moved = await upstreamTip(f);

    const result = await applyConfigChange(PERSON, flagOff(f.project), { files: [{ path: 'kortix.yaml', content: 'default_agent: worker\n' }], removes: [], base, message: 'm' });

    expect(result).toEqual({ status: 'head_moved' });
    expect(await upstreamTip(f)).toBe(moved);
    expect(await upstreamFile(f, 'kortix.yaml')).toBe(SEED['kortix.yaml']);
  });
});
