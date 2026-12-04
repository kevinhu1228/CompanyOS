/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit whose root manifest is not YAML, or that has
 * no manifest, hides an agent's or a skill's files at the paths the head
 * config would read there.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths, and the first Kortix skill (K) at `tools/<K>/`. Each commit holds
 * the old layout (`prompts/writer.md`, `lib/skills/notes/`) and a folder
 * `skills/<K>/`:
 * - `valid`: the manifest names the old paths and not K;
 * - `rootNotYaml`: the next commit after `valid`; its manifest is not YAML;
 * - `none`: no manifest;
 * - `noGood`: the next commit after `none`; its manifest is not YAML.
 * - At `rootNotYaml`, OUT reads neither old path: `valid`, the newest earlier
 *   commit whose manifest is YAML, names them, as the head config reads a
 *   head that is not YAML.
 * - At every commit, OUT does not read `skills/<K>/SKILL.md`: no manifest
 *   that applies there names K, so K is the Kortix skill there, as the head
 *   config lists it. At `noGood` no earlier manifest applies.
 * - IN and the owner read every file.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { K, NOT_YAML, OLD_FILES, OLD_ROOT, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

let w: ScopedCommits;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-root-http');
  w = await scopedCommits('agent-skill-scope-version-root', {
    valid: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT } },
    rootNotYaml: { files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML }, parent: 'valid' },
    none: { files: OLD_FILES },
    noGood: { files: { ...OLD_FILES, 'kortix.yaml': NOT_YAML }, parent: 'none' },
  });
});

afterAll(async () => {
  await w?.remove();
});

describe('a commit whose manifest is not YAML', () => {
  test("the skill folder and the agent's prompt file the newest earlier YAML manifest declares are hidden", async () => {
    await w.expectHidden('rootNotYaml', 'lib/skills/notes/SKILL.md');
    await w.expectHidden('rootNotYaml', 'prompts/writer.md');
  });
});

describe('a Kortix skill at a commit that does not name it', () => {
  test('its folder is hidden at a commit with a manifest, with a root that is not YAML, and with no manifest', async () => {
    for (const commit of ['valid', 'rootNotYaml', 'noGood', 'none']) await w.expectHidden(commit, `skills/${K}/SKILL.md`);
  });
});
