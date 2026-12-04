/**
 * What a config path is (Config Volume Plan P3.2): the files that move to the
 * config volume, each with the class that says why. Everything else is
 * workspace content (plan task P6.1).
 */
import { describe, expect, test } from 'bun:test';
import { configPathClass, configReferences, isConfigPath, isContentPath, type ConfigPathRules } from './config-paths';

const classes = (paths: string[], rules?: ConfigPathRules) => Object.fromEntries(paths.map((p) => [p, configPathClass(p, rules)]));
const notConfig = (paths: string[], rules?: ConfigPathRules) => paths.filter((p) => isConfigPath(p, rules));

describe('configPathClass', () => {
  test('the manifest names, the root files and the fixed folders have their class', () => {
    expect(
      classes([
        'kortix.yaml',
        'kortix.yml',
        'kortix.toml',
        'AGENTS.md',
        'CLAUDE.md',
        'agents/team/lead.md',
        'skills/notes/assets/logo.png',
        'workflows/nightly.yaml',
        'tools/search.ts',
        'evals/smoke/task.toml',
        'prompts/review.md',
        'commands/ship.md',
        'connectors/crm.yaml',
        'triggers/team/weekly.yaml',
        'harnesses/opencode/opencode.json',
        '.kortix/opencode/agents/old.md',
      ]),
    ).toEqual({
      'kortix.yaml': 'manifest',
      'kortix.yml': 'manifest',
      'kortix.toml': 'manifest',
      'AGENTS.md': 'convention',
      'CLAUDE.md': 'convention',
      'agents/team/lead.md': 'convention',
      'skills/notes/assets/logo.png': 'convention',
      'workflows/nightly.yaml': 'convention',
      'tools/search.ts': 'convention',
      'evals/smoke/task.toml': 'convention',
      'prompts/review.md': 'convention',
      'commands/ship.md': 'convention',
      'connectors/crm.yaml': 'convention',
      'triggers/team/weekly.yaml': 'convention',
      'harnesses/opencode/opencode.json': 'convention',
      '.kortix/opencode/agents/old.md': 'convention',
    });
  });

  test('no reader needs a root yaml, a Dockerfile, or any other file that nothing names', () => {
    expect(
      notConfig([
        'team.yaml',
        'docker-compose.yml',
        'Dockerfile',
        'services/api/Dockerfile',
        'docker/base.Dockerfile',
        'README.md',
        'guides/agents/a.md',
        'src/index.ts',
        'package.json',
        '.kortix/settings.json',
        'harnesses/pi/config.json',
      ]),
    ).toEqual([]);
  });

  test('a custom manifest_path: its stem as yaml, yml or toml is the manifest, and the root kortix.yaml and kortix.yml still are', () => {
    const rules = { manifestPath: 'config/kortix.yaml' };
    expect(classes(['config/kortix.yaml', 'config/kortix.yml', 'config/kortix.toml', 'kortix.yaml', 'kortix.yml', 'kortix.toml', 'config/other.yaml'], rules)).toEqual({
      'config/kortix.yaml': 'manifest',
      'config/kortix.yml': 'manifest',
      'config/kortix.toml': 'manifest',
      'kortix.yaml': 'manifest',
      'kortix.yml': 'manifest',
      'kortix.toml': null,
      'config/other.yaml': null,
    });
    expect(configPathClass('setup/team.yml', { manifestPath: '/setup/team.toml' })).toBe('manifest');
  });

  test('matching is case-sensitive, as git paths and every config reader are', () => {
    expect(notConfig(['Agents/worker.md', 'SKILLS/notes/SKILL.md', 'agents.md', 'AGENTS.MD', 'claude.md', 'Kortix.yaml', 'KORTIX.YML'])).toEqual([]);
  });

  test('a leading / or ./ is ignored; a path that names no file or climbs has no class', () => {
    expect(classes(['/kortix.yaml', './agents/worker.md', '//skills/notes/SKILL.md'])).toEqual({
      '/kortix.yaml': 'manifest',
      './agents/worker.md': 'convention',
      '//skills/notes/SKILL.md': 'convention',
    });
    expect(notConfig(['', '/', './', 'agents/', 'agents/../README.md', 'agents/./worker.md', 'agents//worker.md'])).toEqual([]);
  });

  test('a reference and a closure file have their class; the manifest and a fixed folder win over both', () => {
    const rules: ConfigPathRules = {
      references: { files: new Set(['guides/prompts/writer.md', 'agents/x.md']), folders: ['library/research'] },
      closure: new Set(['src/lib/http.ts', 'package.json', 'guides/prompts/writer.md', 'kortix.yaml']),
    };
    expect(classes(['guides/prompts/writer.md', 'library/research/SKILL.md', 'library/researcher/SKILL.md', 'library/research', 'src/lib/http.ts', 'package.json', 'agents/x.md', 'kortix.yaml'], rules)).toEqual({
      'guides/prompts/writer.md': 'reference',
      'library/research/SKILL.md': 'reference',
      'library/researcher/SKILL.md': null,
      'library/research': null,
      'src/lib/http.ts': 'closure',
      'package.json': 'closure',
      'agents/x.md': 'convention',
      'kortix.yaml': 'manifest',
    });
  });
});

describe('isContentPath', () => {
  test('memory/ and apps/<slug>/ at any depth are content; a file directly in apps/ is not', () => {
    expect(['memory/notes.md', 'memory/kortix.yaml', 'apps/site/kortix.yaml', 'apps/site/prompts/helper.md', 'apps/site/src/lib/http.ts', '/memory/a.md'].filter((p) => !isContentPath(p))).toEqual([]);
    expect(['apps/readme.yaml', 'Memory/notes.md', 'guides/memory/a.md', 'kortix.yaml'].filter((p) => isContentPath(p))).toEqual([]);
  });

  test('a path a reader needs under memory/ or apps/<slug>/ keeps its class but is no config path', () => {
    const rules: ConfigPathRules = {
      manifestPath: 'apps/site/kortix.yaml',
      references: { files: new Set(['apps/site/prompts/helper.md', 'memory/notes/agent.md']), folders: ['memory/skills/recall'] },
      closure: new Set(['apps/site/src/lib/http.ts']),
    };
    const paths = ['apps/site/kortix.yaml', 'apps/site/prompts/helper.md', 'memory/notes/agent.md', 'memory/skills/recall/SKILL.md', 'apps/site/src/lib/http.ts'];
    expect(classes(paths, rules)).toEqual({
      'apps/site/kortix.yaml': 'manifest',
      'apps/site/prompts/helper.md': 'reference',
      'memory/notes/agent.md': 'reference',
      'memory/skills/recall/SKILL.md': 'reference',
      'apps/site/src/lib/http.ts': 'closure',
    });
    expect(notConfig(paths, rules)).toEqual([]);
  });
});

describe('configReferences', () => {
  const raw = {
    agents: {
      writer: { prompt_file: 'guides/prompts/writer.md' },
      noter: { prompt_file: 'memory/prompt.md' },
      bad: { prompt_file: '../outside.md' },
      inline: { prompt: 'Write.' },
    },
    commands: { ship: { prompt_file: './guides/commands/ship.md' } },
    skills: { research: 'library/research', escape: '/etc/skills' },
    tools: { lookup: 'lib/lookup.ts' },
    environments: { base: { dockerfile: 'docker/base.containerfile' }, plain: { image: 'ubuntu:24.04' } },
    connectors: [
      { slug: 'crm', provider: 'openapi', spec: 'specs/crm.json' },
      { slug: 'web', provider: 'openapi', spec: 'https://example.test/openapi.json' },
    ],
    evals: { nightly: { config: 'qa/nightly.yaml', tasks: 'qa/tasks' } },
  };
  const refs = configReferences(raw, ['setup/team.yaml']);

  test('collects the files and folders the merged manifest names; a URL, an absolute path and a path that climbs name nothing', () => {
    expect([...refs.files].sort()).toEqual([
      'docker/base.containerfile',
      'guides/commands/ship.md',
      'guides/prompts/writer.md',
      'lib/lookup.ts',
      'memory/prompt.md',
      'setup/team.yaml',
      'specs/crm.json',
    ]);
    expect([...refs.folders].sort()).toEqual(['library/research']);
  });

  test('a manifest that names nothing adds nothing', () => {
    expect(configReferences({})).toEqual({ files: new Set(), folders: new Set() });
    expect([...configReferences({ agents: 'not a map', skills: ['x'], connectors: { a: { spec: 'x.json' } } }).files]).toEqual([]);
  });
});
