/**
 * Every deprecation keeps old files working: the old shape validates with one
 * warning that names its fix, reads as the latest shape, and `--fix` writes a
 * file with no issue that keeps its comments. A new entry in DEPRECATIONS
 * without a case here fails the first test.
 */
import { describe, expect, test } from 'bun:test';
import { CANONICAL_REWRITES, DEPRECATIONS, fixManifestText, parseManifestText, rewriteManifestText, validateManifest } from '../index.ts';

/** id → [old file, path of the warning, the latest shape it reads as]. */
const CASES: Record<string, [string, string, Record<string, unknown>]> = {
  'drop-kortix-version': ['# keep me\nkortix_version: 3\nproject:\n  name: p\n', 'kortix_version', { project: { name: 'p' } }],
  'tools-explicit': ['agents:\n  a:\n    prompt: x\n', 'agents.a.tools', { agents: { a: { prompt: 'x', tools: '*' } } }],
  'agent-disable': ['agents:\n  a:\n    prompt: x\n    tools: all\n    # keep me\n    disable: true\n', 'agents.a.disable', { agents: { a: { prompt: 'x', tools: 'all', enabled: false } } }],
  'agent-env': ['agents:\n  a:\n    prompt: x\n    tools: all\n    env: all\n', 'agents.a.env', { agents: { a: { prompt: 'x', tools: 'all', secrets: 'all' } } }],
  'agent-kortix-cli': ['agents:\n  a:\n    prompt: x\n    tools: all\n    kortix_cli: [project.file.read]\n', 'agents.a.kortix_cli', { agents: { a: { prompt: 'x', tools: 'all', kortix_permissions: ['project.file.read'] } } }],
  'agent-connectors-personal': [
    'connectors:\n  - slug: gh\n    provider: mcp\n    url: https://mcp.example.test\nagents:\n  a:\n    prompt: x\n    tools: all\n    connectors: [gh]\n    connectors_personal: [gh]\n',
    'agents.a.connectors_personal',
    { connectors: [{ slug: 'gh', provider: 'mcp', url: 'https://mcp.example.test' }], agents: { a: { prompt: 'x', tools: 'all', connectors: ['gh'], connectors_required: ['gh'] } } },
  ],
  'agent-repository-access': ['agents:\n  a:\n    prompt: x\n    tools: all\n    repository_access: true\n', 'agents.a.repository_access', { agents: { a: { prompt: 'x', tools: 'all', kortix_permissions: ['workspace.gitops.read'] } } }],
  'agent-workspace-mode': ['agents:\n  a:\n    prompt: x\n    tools: all\n    workspace: branch\n', 'agents.a.workspace', { agents: { a: { prompt: 'x', tools: 'all', kortix_permissions: ['workspace.gitops.read'] } } }],
  'agent-workspace': ['agents:\n  a:\n    prompt: x\n    tools: all\n    workspace: { project_repository: true }\n', 'agents.a.workspace', { agents: { a: { prompt: 'x', tools: 'all', kortix_permissions: ['workspace.gitops.read'] } } }],
  'sandbox-templates': ['sandboxes:\n  - slug: py\n    image: python:3.12-slim\n', 'sandboxes', { environments: { py: { image: 'python:3.12-slim' } } }],
  'sandbox-singular': ['sandbox:\n  dockerfile: Dockerfile\n  context: .\n', 'sandbox', { environments: { project: { dockerfile: 'Dockerfile' } }, default_environment: 'project' }],
  environments: [
    [
      'sandbox:',
      '  default: py',
      '  templates:',
      '    # keep me',
      '    - slug: py',
      '      image: python:3.12-slim',
      '      cpu: 2',
      'agents:',
      '  a:',
      '    prompt: x',
      '    tools: all',
      '    sandbox: py',
      '    workspace:',
      '      repos: [{ path: /workspace }]',
      '      setup: [pnpm install]',
      '    network_egress: { version: 1, default: deny, rules: [] }',
      '',
    ].join('\n'),
    'sandbox',
    {
      environments: { py: { image: 'python:3.12-slim', cpu: 2, repos: [{ path: '/workspace' }], setup: ['pnpm install'] } },
      default_environment: 'py',
      agents: { a: { prompt: 'x', tools: 'all', environment: 'py' } },
    },
  ],
  'acp-runtimes': ['runtimes:\n  opencode:\n    harness: opencode\nagents:\n  a:\n    prompt: x\n    tools: all\n    runtime: opencode\n', 'runtimes', { agents: { a: { prompt: 'x', tools: 'all' } } }],
  'permission-renamed': ['agents:\n  a:\n    prompt: x\n    tools: all\n    kortix_permissions: [project.cr.open]\n', 'agents.a.kortix_permissions', { agents: { a: { prompt: 'x', tools: 'all', kortix_permissions: ['project.gitops.push'] } } }],
  'agent-mode-primary': ['agents:\n  a:\n    prompt: x\n    tools: all\n    # keep me\n    mode: primary\n', 'agents.a.mode', { agents: { a: { prompt: 'x', tools: 'all', primary: true } } }],
  'agent-mode': ['agents:\n  a:\n    prompt: x\n    tools: all\n    # keep me\n    mode: subagent\n  b:\n    prompt: y\n    tools: all\n    mode: all\n', 'agents.a.mode', { agents: { a: { prompt: 'x', tools: 'all' }, b: { prompt: 'y', tools: 'all' } } }],
  'agent-hidden': ['agents:\n  a:\n    prompt: x\n    tools: all\n    hidden: true\n', 'agents.a.hidden', { agents: { a: { prompt: 'x', tools: 'all' } } }],
  'tool-retired': ['agents:\n  a:\n    prompt: x\n    tools: [web_search, kortix-connectors_call]\n', 'agents.a.tools', { agents: { a: { prompt: 'x', tools: ['web_search'] } } }],
};

test('every deprecation has a case', () => {
  expect(DEPRECATIONS.map((d) => d.id).sort()).toEqual(Object.keys(CASES).sort());
});

describe.each(Object.entries(CASES))('%s', (id, [old, path, latest]) => {
  test('the old shape validates: one warning, its fix and line, no error', () => {
    const result = validateManifest(old);
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
    const warning = result.issues.find((i) => i.fix === id);
    expect(warning).toMatchObject({ path, severity: 'warning' });
    expect(warning?.line).toBeGreaterThan(0);
  });

  test('a reader gets the latest shape', () => {
    expect(parseManifestText(old)).toEqual(latest);
    expect(validateManifest(old).parsed).toEqual(latest);
  });

  test('--fix writes the latest shape with no issue and keeps comments', () => {
    const { text, fixed } = fixManifestText(old);
    expect(fixed.map((f) => f.id)).toContain(id);
    expect(validateManifest(text).issues).toEqual([]);
    for (const comment of old.match(/# .*/g) ?? []) expect(text).toContain(comment);
    expect(fixManifestText(text).text).toBe(text);
  });
});

test('tools-explicit writes the canonical, double-quoted `tools: "*"`', () => {
  expect(fixManifestText('agents:\n  a:\n    prompt: x\n').text).toBe('agents:\n  a:\n    prompt: x\n    tools: "*"\n');
  expect(DEPRECATIONS.find((d) => d.id === 'tools-explicit')?.summary).toContain('Write `tools: "*"`');
});

test('--fix changes only the lines a deprecation changes: no folding, padding, spacing or indent changes', () => {
  const rest = [
    'project:',
    '  name: p   # two spaces before this comment',
    "  description: 'single quoted'",
    'agents:',
    '  a:',
    `    prompt: "${'x '.repeat(70).trim()}"`,
    '    tools: [read, bash]',
    '    skills:',
    '    - one',
    '    - two',
    '    description: plain text that is quite long and goes well past the eighty character limit of the default',
    '',
  ].join('\n');
  expect(fixManifestText(`kortix_version: 3\n${rest}`).text).toBe(rest);
  // `sandbox: default` named the Kortix image: the environments rewrite deletes the line and changes no other.
  const withSandbox = rest.replace('    skills:\n', '    sandbox: default\n    skills:\n');
  expect(fixManifestText(withSandbox).text).toBe(rest);
});

test('a conflict is not rewritten: it stays an error', () => {
  const result = validateManifest('agents:\n  a:\n    prompt: x\n    tools: all\n    kortix_cli: [project.file.read]\n    kortix_permissions: [project.read]\n');
  expect(result.issues.filter((i) => i.severity === 'error').map((i) => i.path)).toContain('agents.a.kortix_cli');
});

/**
 * `kortix validate --fix` also updates a valid file to the canonical
 * spelling: `all` on a grant becomes `"*"`. `all` stays valid, so validate
 * does not warn, a reader keeps the file's value, and an API save does not
 * rewrite a line it did not change.
 */
describe('every-grant-star', () => {
  const old = 'agents:\n  a:\n    prompt: x\n    # keep me\n    tools: all\n    skills: ALL\n    connectors: [gh]\n    primary: true\n    secrets: "*"\n';

  test('is a canonical rewrite, not a deprecation', () => {
    expect(CANONICAL_REWRITES.map((r) => r.id)).toEqual(['every-grant-star']);
    expect(DEPRECATIONS.map((d) => d.id)).not.toContain('every-grant-star');
  });

  test('--fix writes "*" for every `all` grant, keeps comments, lists, `primary` and an existing "*"', () => {
    const { text, fixed } = fixManifestText(old, { canonical: true });
    expect(text).toBe('agents:\n  a:\n    prompt: x\n    # keep me\n    tools: "*"\n    skills: "*"\n    connectors: [gh]\n    primary: true\n    secrets: "*"\n');
    expect(fixed).toEqual([
      { id: 'every-grant-star', path: 'agents.a.tools' },
      { id: 'every-grant-star', path: 'agents.a.skills' },
    ]);
    expect(fixManifestText(text, { canonical: true })).toEqual({ text, fixed: [] });
  });

  test('keeps a trailing comment and an anchor on the rewritten value', () => {
    expect(fixManifestText('agents:\n  a:\n    prompt: x\n    tools: all # every tool\n', { canonical: true }).text).toBe('agents:\n  a:\n    prompt: x\n    tools: "*" # every tool\n');
    const anchored = fixManifestText('agents:\n  a:\n    prompt: x\n    tools: &every all\n    skills: *every\n', { canonical: true });
    expect(anchored.text).toBe('agents:\n  a:\n    prompt: x\n    tools: &every "*"\n    skills: *every\n');
    // A reader refuses the alias (`YAML_ALIAS_MESSAGE`): the library resolves an alias by walking the document.
    expect(() => parseManifestText(anchored.text)).toThrow(/does not read YAML aliases \(\*name\).* at line 5, column 13/);
  });

  test('validate does not warn about `all`, and a reader keeps it', () => {
    expect(validateManifest(old).issues.filter((i) => i.fix === 'every-grant-star')).toEqual([]);
    expect((parseManifestText(old).agents as Record<string, Record<string, unknown>>).a!.tools).toBe('all');
  });

  test('an API save that does not change the grant keeps its line', () => {
    const desired = parseManifestText(old);
    (desired.agents as Record<string, Record<string, unknown>>).a!.prompt = 'y';
    const text = rewriteManifestText(old, desired);
    expect(text).toContain('    tools: all\n');
    expect(text).toContain('    prompt: y\n');
  });

  test('an ordinary write keeps `all`; only --fix rewrites it', () => {
    expect(fixManifestText(old)).toEqual({ text: old, fixed: [] });
  });
});

describe('agent-workspace keeps what project_repository: true meant: the agent may clone', () => {
  const kortixPermissions = (block: string) =>
    (parseManifestText(`agents:\n  a:\n    prompt: x\n${block}`).agents as Record<string, Record<string, unknown>>).a.kortix_permissions;
  test('true adds workspace.gitops.read to every grant shape that lacks it', () => {
    expect(kortixPermissions('    workspace: { project_repository: true }\n')).toEqual(['workspace.gitops.read']);
    expect(kortixPermissions('    workspace: { project_repository: true }\n    kortix_permissions: none\n')).toEqual(['workspace.gitops.read']);
    expect(kortixPermissions('    workspace: { project_repository: true }\n    kortix_permissions: [workspace.read]\n')).toEqual(['workspace.read', 'workspace.gitops.read']);
    expect(kortixPermissions('    workspace: { project_repository: true }\n    kortix_permissions: [project.gitops.read]\n')).toEqual(['project.gitops.read']);
    expect(kortixPermissions('    workspace: { project_repository: true }\n    kortix_permissions: "*"\n')).toBe('*');
  });
  test('false, read and an omitted value grant nothing', () => {
    expect(kortixPermissions('    workspace: { project_repository: false }\n')).toBeUndefined();
    expect(kortixPermissions('    workspace: read\n')).toBeUndefined();
    expect(kortixPermissions('    workspace: runtime\n    kortix_permissions: [workspace.read]\n')).toEqual(['workspace.read']);
  });
});

describe('agent-workspace leaves the repos and setup to the environments rewrite', () => {
  test('a map with project_repository loses only that key, and true still grants the clone', () => {
    const parsed = parseManifestText('agents:\n  a:\n    prompt: x\n    workspace:\n      project_repository: true\n      setup: [pnpm install]\n');
    expect(parsed.environments).toEqual({ a: { setup: ['pnpm install'] } });
    expect((parsed.agents as Record<string, Record<string, unknown>>).a).toEqual({ prompt: 'x', tools: '*', kortix_permissions: ['workspace.gitops.read'], environment: 'a' });
  });
  test('a repos-only map is not an agent-workspace fix', () => {
    const text = 'agents:\n  a:\n    prompt: x\n    workspace:\n      repos: [{ path: /workspace }]\n';
    expect(validateManifest(text).issues.filter((issue) => issue.fix === 'agent-workspace')).toEqual([]);
  });
});

describe('environments rewrite: repos and setup land where they keep their meaning', () => {
  const read = (text: string) => parseManifestText(text) as { environments?: Record<string, unknown>; default_environment?: string; agents: Record<string, Record<string, unknown>> };
  const templates = 'sandbox:\n  templates:\n    - slug: py\n      image: python:3.12-slim\n';

  test('agents on one template with different setup each get their own copy; the template keeps no clones', () => {
    const parsed = read(`${templates}agents:\n  a:\n    prompt: x\n    sandbox: py\n    workspace: { setup: [make a] }\n  b:\n    prompt: y\n    sandbox: py\n    workspace: { setup: [make b] }\n  c:\n    prompt: z\n    sandbox: py\n`);
    expect(parsed.environments).toEqual({
      py: { image: 'python:3.12-slim' },
      a: { image: 'python:3.12-slim', setup: ['make a'] },
      b: { image: 'python:3.12-slim', setup: ['make b'] },
    });
    expect([parsed.agents.a?.environment, parsed.agents.b?.environment, parsed.agents.c?.environment]).toEqual(['a', 'b', 'py']);
  });

  test('agents on one template with the same repos share it', () => {
    const parsed = read(`${templates}agents:\n  a:\n    prompt: x\n    sandbox: py\n    workspace: { repos: [{ path: /workspace }] }\n  b:\n    prompt: y\n    sandbox: py\n    workspace: { repos: [{ path: /workspace }] }\n`);
    expect(parsed.environments).toEqual({ py: { image: 'python:3.12-slim', repos: [{ path: '/workspace' }] } });
    expect([parsed.agents.a?.environment, parsed.agents.b?.environment]).toEqual(['py', 'py']);
  });

  test('a new environment never takes a name already used', () => {
    const parsed = read(`sandbox:\n  templates:\n    - slug: a\n      image: python:3.12-slim\nagents:\n  a:\n    prompt: x\n    workspace: { setup: [make] }\n  b:\n    prompt: y\n    sandbox: a\n`);
    expect(parsed.environments).toEqual({ a: { image: 'python:3.12-slim' }, 'a-env': { setup: ['make'] } });
    expect(parsed.agents.a?.environment).toBe('a-env');
  });

  test('residential_proxy moves under network', () => {
    expect(read('sandbox:\n  templates:\n    - slug: r\n      image: python:3.12-slim\n      residential_proxy: { country: de }\n').environments).toEqual({
      r: { image: 'python:3.12-slim', network: { residential_proxy: { country: 'de' } } },
    });
  });

  test('a sandbox that conflicts with workspace.sandbox stays an error', () => {
    const result = validateManifest(`${templates}agents:\n  a:\n    prompt: x\n    tools: all\n    sandbox: py\n    workspace: { sandbox: other }\n`);
    expect(result.issues.find((i) => i.path === 'agents.a.sandbox')).toMatchObject({ severity: 'error' });
  });

  test('network_egress beside an environment is deleted; the environment stays', () => {
    const parsed = read('agents:\n  a:\n    prompt: x\n    environment: default\n    network_egress: { version: 1, default: deny, rules: [] }\n');
    expect(parsed.agents.a).toEqual({ prompt: 'x', tools: '*', environment: 'default' });
  });

  test('network_egress alone is deleted: it never took effect', () => {
    const parsed = read('agents:\n  a:\n    prompt: x\n    network_egress: { version: 1, default: deny, rules: [] }\n');
    expect(parsed.agents.a).toEqual({ prompt: 'x', tools: '*' });
    expect(parsed.environments).toBeUndefined();
  });
});
