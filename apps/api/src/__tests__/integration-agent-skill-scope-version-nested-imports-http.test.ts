/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit where a file that an imported file imports is
 * gone hides the files of the agents and skills that file declared, at the
 * paths the newest earlier commit whose imports resolve names. That commit
 * keeps the same manifest file and the same imported file as the broken one.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths. Each commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`); its root manifest names only `editor` and imports
 * `shared/team.yaml`, which only imports `shared/base.yaml`:
 * - `resolved`: `shared/base.yaml` declares `writer` and `notes` at the old paths;
 * - `baseGone`: the same two files, and the commit does not hold `shared/base.yaml`.
 * At `baseGone`, OUT reads neither old path; IN and the owner read both.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { OLD_FILES, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

const ROOT = 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
const TEAM = 'imports:\n  - shared/base.yaml\n';
const BASE = 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n';

let w: ScopedCommits;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-nested-imports-http');
  w = await scopedCommits('agent-skill-scope-version-nested-imports', {
    resolved: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': TEAM, 'shared/base.yaml': BASE } },
    baseGone: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': TEAM }, parent: 'resolved' },
  });
});

afterAll(async () => {
  await w?.remove();
});

describe('a commit whose nested import does not resolve', () => {
  test("a file an imported file imports, which the commit no longer holds: the agent's prompt file and the skill folder it declared are hidden", async () => {
    await w.expectHidden('baseGone', 'prompts/writer.md');
    await w.expectHidden('baseGone', 'lib/skills/notes/SKILL.md');
  });
});
