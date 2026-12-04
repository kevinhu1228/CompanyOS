/**
 * Integration test (the app over HTTP, real Postgres, a real local git
 * upstream): a read at a commit whose `imports:` do not resolve hides an
 * agent's or a skill's files at the paths its root manifest names, as the
 * head config reads a root whose imports fail.
 *
 * The fixture (`helpers/agent-skill-scope-commits.ts`) declares the head
 * paths. Each commit holds the old layout (`prompts/writer.md`,
 * `lib/skills/notes/`), and its manifest names the old paths:
 * - `missing`: the manifest imports a file the commit does not hold;
 * - `notYaml`: the same, and the imported file is not YAML.
 * At both, OUT reads neither old path; IN and the owner read both.
 */
import { afterAll, beforeAll, describe, test } from 'bun:test';
import { IMPORTS, NOT_YAML, OLD_FILES, OLD_ROOT, scopedCommits, type ScopedCommits } from './helpers/agent-skill-scope-commits';

let w: ScopedCommits;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-agent-skill-scope-version-manifest-http');
  w = await scopedCommits('agent-skill-scope-version-manifest', {
    missing: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS } },
    notYaml: { files: { ...OLD_FILES, 'kortix.yaml': OLD_ROOT + IMPORTS, 'shared/team.yaml': NOT_YAML } },
  });
});

afterAll(async () => {
  await w?.remove();
});

describe('a commit whose imports do not resolve', () => {
  test('an import the commit does not hold: the skill folder the root declares is hidden', async () => {
    await w.expectHidden('missing', 'lib/skills/notes/SKILL.md');
  });

  test("an import the commit does not hold: the agent's prompt file the root declares is hidden", async () => {
    await w.expectHidden('missing', 'prompts/writer.md');
  });

  test("an imported file that is not YAML: the skill folder and the agent's prompt file the root declares are hidden", async () => {
    await w.expectHidden('notYaml', 'lib/skills/notes/SKILL.md');
    await w.expectHidden('notYaml', 'prompts/writer.md');
  });
});
