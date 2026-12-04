/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit whose `imports:` do not resolve hides the
 * files of the agents and skills its imported file declared, at the paths
 * the newest earlier commit whose imports resolve names.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths. Each commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`); its root manifest names only `editor` and imports
 * `shared/team.yaml`:
 * - `resolved`: `shared/team.yaml` declares `writer` and `notes` at the old paths;
 * - `importGone`: the same root, and the commit does not hold the imported file;
 * - `importNotYaml`: the same root, and the imported file is not YAML.
 * At `importGone` and `importNotYaml`, OUT reads neither old path; IN and the
 * owner read both.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { NOT_YAML, OLD_FILES, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

const ROOT = 'default_agent: editor\nagents:\n  editor:\n    prompt_file: agents/editor.md\nimports:\n  - shared/team.yaml\n';
const TEAM = 'agents:\n  writer:\n    prompt_file: prompts/writer.md\nskills:\n  notes: lib/skills/notes\n';

let w: ScopedCommits;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-imports-http');
  w = await scopedCommits('agent-skill-scope-version-imports', {
    resolved: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': TEAM } },
    importGone: { files: { ...OLD_FILES, 'kortix.yaml': ROOT }, parent: 'resolved' },
    importNotYaml: { files: { ...OLD_FILES, 'kortix.yaml': ROOT, 'shared/team.yaml': NOT_YAML }, parent: 'importGone' },
  });
});

afterAll(async () => {
  await w?.remove();
});

describe('a commit whose imports do not resolve', () => {
  test("an imported file the commit no longer holds: the agent's prompt file and the skill folder it declared are hidden", async () => {
    await w.expectHidden('importGone', 'prompts/writer.md');
    await w.expectHidden('importGone', 'lib/skills/notes/SKILL.md');
  });

  test('an imported file that is not YAML, after a commit without it: the paths the last commit whose imports resolve declares are hidden', async () => {
    await w.expectHidden('importNotYaml', 'prompts/writer.md');
    await w.expectHidden('importNotYaml', 'lib/skills/notes/SKILL.md');
  });
});
