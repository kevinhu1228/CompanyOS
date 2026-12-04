import { describe, expect, test } from 'bun:test';
import { type ManifestIssue, validateManifest } from '../index.ts';

import { GOLDEN_V3 as GOLDEN } from './fixtures/golden-v3.ts';

function check(yaml: string): { errors: ManifestIssue[]; warnings: ManifestIssue[] } {
  const result = validateManifest(yaml);
  return {
    errors: result.issues.filter((issue) => issue.severity === 'error'),
    warnings: result.issues.filter((issue) => issue.severity === 'warning'),
  };
}

const errorPaths = (yaml: string) => check(yaml).errors.map((issue) => issue.path);
const swap = (from: string, to: string) => {
  if (!GOLDEN.includes(from)) throw new Error(`fixture has no "${from}"`);
  return GOLDEN.replace(from, to);
};

describe('a change_request trigger', () => {
  const merged = (filter: string) =>
    swap(
      '    prompt: Write the weekly support report for the last 7 days.\n',
      `    prompt: Write the weekly support report for the last 7 days.\n  - slug: merged\n    type: change_request\n    agent: assistant\n${filter}    prompt: Verify {{ change_request.number }} on prod.\n`,
    );

  test('is valid with no filter, and with filter.base', () => {
    expect(check(merged('')).errors).toEqual([]);
    expect(check(merged('    filter: { base: main }\n')).errors).toEqual([]);
    expect(check(merged('    filter: { base: main, change_request.title: { prefix: [fix] } }\n')).errors).toEqual([]);
  });

  test('filter.base must be a branch name', () => {
    expect(errorPaths(merged('    filter: { base: "" }\n'))).toContain('triggers[1].filter');
    expect(errorPaths(merged('    filter: { base: { in: [main] } }\n'))).toContain('triggers[1].filter');
  });

  test('takes no schedule, webhook or connector keys', () => {
    expect(errorPaths(merged('    every: 5m\n'))).toContain('triggers[1].every');
    expect(errorPaths(merged('    connector: github\n')).length).toBeGreaterThan(0);
  });
});

describe('the golden manifest', () => {
  test('is valid with no warnings', () => {
    const { errors, warnings } = check(GOLDEN);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe('top-level keys', () => {
  test.each([
    ['opencode:\n  config_dir: harnesses/opencode', 'opencode'],
    ['pi:\n  config_dir: harnesses/pi', 'pi'],
    ['harnesses:\n  pi:\n    codemode: on', 'harnesses'],
    ['permission: allow', 'permission'],
    ['channels: []', 'channels'],
    ['agentz: {}', 'agentz'],
  ])('rejects %s', (line, path) => {
    const { errors } = check(`${GOLDEN}\n${line}\n`);
    expect(errors.map((issue) => issue.path)).toContain(path);
  });

  test('a harness key names its replacement', () => {
    const { errors } = check(`${GOLDEN}\nharnesses:\n  pi:\n    codemode: on\n`);
    expect(errors.find((issue) => issue.path === 'harnesses')?.message).toContain('extensions');
  });

  test('default_agent must be a declared agent; any one is allowed', () => {
    expect(errorPaths(swap('default_agent: assistant', 'default_agent: researcher'))).toEqual([]);
    expect(errorPaths(swap('default_agent: assistant', 'default_agent: nobody'))).toContain('default_agent');
  });
});

describe('registries', () => {
  test('a skill is a folder whose name is the skill name', () => {
    expect(errorPaths(swap('pdf: skills/pdf', 'pdf: skills/pdf-tools'))).toContain('skills.pdf');
    expect(errorPaths(swap('pdf: skills/pdf', 'pdf: ../skills/pdf'))).toContain('skills.pdf');
    expect(errorPaths(swap('pdf: skills/pdf', 'pdf: skills/pdf/SKILL.md'))).toContain('skills.pdf');
    expect(errorPaths(swap('pdf: skills/pdf', 'Pdf: skills/Pdf'))).toContain('skills.Pdf');
  });

  test('a project skill must not take a Kortix skill name', () => {
    expect(errorPaths(swap('pdf: skills/pdf', 'kortix-pdf: skills/kortix-pdf'))).toContain('skills.kortix-pdf');
  });

  test('a tool is a module path, never kortix:<name> and never a harness tool name', () => {
    expect(errorPaths(swap('lookup_order: tools/lookup_order.ts', 'lookup_order: kortix:web_search'))).toContain('tools.lookup_order');
    expect(errorPaths(swap('lookup_order: tools/lookup_order.ts', 'bash: tools/bash.ts'))).toContain('tools.bash');
    expect(errorPaths(swap('lookup_order: tools/lookup_order.ts', 'lookup_order: tools/lookup_order.py'))).toContain('tools.lookup_order');
  });

  test('a project tool may replace a Kortix tool', () => {
    expect(errorPaths(swap('lookup_order: tools/lookup_order.ts', 'web_search: tools/search.ts').replace('exclude: [lookup_order]', 'exclude: [web_search]'))).toEqual([]);
  });

  test('a command takes exactly one of prompt or prompt_file', () => {
    expect(errorPaths(swap('    prompt: Summarize $ARGUMENTS in five bullets.\n', '    description: nothing\n'))).toContain('commands.summarize');
    expect(errorPaths(swap('    prompt: Summarize $ARGUMENTS in five bullets.\n', '    prompt: x\n    prompt_file: a.md\n'))).toContain('commands.summarize');
    expect(errorPaths(swap('    prompt: Summarize', '    agent: assistant\n    prompt: Summarize'))).toContain('commands.summarize.agent');
    expect(errorPaths(swap('prompt_file: support/commands/weekly-report.md', 'prompt_file: support/commands/weekly-report.txt'))).toContain('commands.weekly-report.prompt_file');
  });

  test('an extension names at least one harness, each with a valid source', () => {
    expect(errorPaths(swap('  web-access:\n    pi: npm:pi-web-access@0.30.0', '  web-access: {}'))).toContain('extensions.web-access');
    expect(errorPaths(swap('pi: npm:pi-web-access@0.30.0', 'pi: npm:pi-web-access@^0.30.0'))).toContain('extensions.web-access.pi');
    expect(errorPaths(swap('pi: npm:pi-web-access@0.30.0', 'pi: ./extensions/x.ts'))).toContain('extensions.web-access.pi');
    expect(errorPaths(swap('pi: extensions/audit.pi.ts', 'pi: extensions/audit.pi.ts\n    opencode: npm:audit@1.0.0'))).toContain('extensions.audit.opencode');
    expect(errorPaths(swap('pi: extensions/audit.pi.ts', 'pi: extensions/audit.pi.ts\n    claude: x.ts'))).toContain('extensions.audit.claude');
    expect(errorPaths(swap('extensions: ["extensions/*.ts"]', 'bogus: []'))).toContain('extensions.mcp-adapter.pi.bogus');
  });

  test('an OpenCode implementation validates with a deprecation warning', () => {
    const { errors, warnings } = check(swap('pi: extensions/audit.pi.ts', 'pi: extensions/audit.pi.ts\n    opencode: extensions/audit.opencode.ts'));
    expect(errors).toEqual([]);
    expect(warnings.map((issue) => issue.path)).toEqual(['extensions.audit.opencode']);
  });
});

describe('agents', () => {
  test.each([
    ['file: agents/x.md', 'file'],
    ['opencode: {}', 'opencode'],
    ['harnesses: {}', 'harnesses'],
    ['env: all', 'env'],
    ['kortix_cli: all', 'kortix_cli'],
    ['temprature: 0.2', 'temprature'],
  ])('rejects agent key %s', (line, key) => {
    expect(errorPaths(swap('    primary: true\n', `    primary: true\n    ${line}\n`))).toContain(`agents.assistant.${key}`);
  });

  test('prompt and prompt_file are exclusive', () => {
    expect(errorPaths(swap('    prompt_file: agents/assistant.md\n', '    prompt_file: agents/assistant.md\n    prompt: hi\n'))).toContain('agents.assistant.prompt_file');
  });

  test('permission rejects skill and task: the grants own them', () => {
    expect(errorPaths(swap('      external_directory: deny', '      skill: allow'))).toContain('agents.assistant.permission.skill');
    expect(errorPaths(swap('      external_directory: deny', '      task: allow'))).toContain('agents.assistant.permission.task');
    expect(errorPaths(swap('      external_directory: deny', '      external_directory: maybe'))).toContain('agents.assistant.permission.external_directory');
  });

  test('every grant names something registered', () => {
    expect(errorPaths(swap('skills: [triage-rules, kortix-system]', 'skills: [triage-rules, nope]'))).toContain('agents.researcher.skills');
    expect(errorPaths(swap('commands: [weekly-report, summarize]', 'commands: [weekly-report, nope]'))).toContain('agents.assistant.commands');
    expect(errorPaths(swap('extensions: [audit, web-access]', 'extensions: [audit, nope]'))).toContain('agents.assistant.extensions');
    expect(errorPaths(swap('exclude: [lookup_order]', 'exclude: [nope]'))).toContain('agents.researcher.tools');
  });

  test('a grant of a retired Rooms skill or permission validates with a warning', () => {
    const skill = check(swap('skills: [triage-rules, kortix-system]', 'skills: [triage-rules, kortix-rooms]'));
    expect(skill.errors).toEqual([]);
    expect(skill.warnings.map((issue) => issue.path)).toContain('agents.researcher.skills');
    const permission = check(swap('kortix_permissions: [project.session.start]', 'kortix_permissions: [project.session.start, project.room.read]'));
    expect(permission.errors).toEqual([]);
    expect(permission.warnings.some((issue) => issue.message.includes('project.room.read'))).toBe(true);
  });

  test('subagents name other declared subagents', () => {
    expect(errorPaths(swap('subagents: [researcher]', 'subagents: [nobody]'))).toContain('agents.assistant.subagents');
    expect(errorPaths(swap('subagents: [researcher]', 'subagents: [assistant]'))).toContain('agents.assistant.subagents');
    expect(errorPaths(swap('    description: Looks up an account\'s history.\n', '    description: Looks up an account\'s history.\n    enabled: false\n'))).toContain('agents.assistant.subagents');
  });

  test('skills and extensions take { exclude: [...] }: everything but the named ones', () => {
    expect(errorPaths(swap('skills: [triage-rules, kortix-system]', 'skills: { exclude: [kortix-goals, triage-rules] }'))).toEqual([]);
    expect(errorPaths(swap('extensions: [audit, web-access]', 'extensions: { exclude: [audit] }'))).toEqual([]);
    expect(errorPaths(swap('skills: [triage-rules, kortix-system]', 'skills: { exclude: [nope] }'))).toContain('agents.researcher.skills');
    expect(errorPaths(swap('extensions: [audit, web-access]', 'extensions: { exclude: [nope] }'))).toContain('agents.assistant.extensions');
    expect(errorPaths(swap('skills: [triage-rules, kortix-system]', 'skills: { exclude: [triage-rules], also: [] }'))).toContain('agents.researcher.skills');
    expect(errorPaths(swap('skills: [triage-rules, kortix-system]', 'skills: { exclude: triage-rules }'))).toContain('agents.researcher.skills');
  });

  test('subagents and commands do not take the exclude form', () => {
    expect(errorPaths(swap('commands: [weekly-report, summarize]', 'commands: { exclude: [summarize] }'))).toContain('agents.assistant.commands');
  });

  test('tools may name the agent and codemode tools', () => {
    expect(errorPaths(swap('exclude: [lookup_order]', 'exclude: [agent, task, codemode]'))).toEqual([]);
  });

  test('tools rejects the map form', () => {
    expect(errorPaths(swap('    tools: all\n', '    tools:\n      bash: false\n'))).toContain('agents.assistant.tools');
  });

  test('codemode is on, only or off', () => {
    expect(errorPaths(swap('codemode: on', 'codemode: maybe'))).toContain('agents.assistant.codemode');
  });

  test('context is record or summary', () => {
    expect(errorPaths(swap('codemode: on', 'codemode: on\n    context: summary'))).toEqual([]);
    expect(errorPaths(swap('codemode: on', 'codemode: on\n    context: forget'))).toContain('agents.assistant.context');
  });

  test('connectors_required stays a subset of connectors', () => {
    expect(errorPaths(swap('    connectors: all\n', '    connectors: [a]\n    connectors_required: [b]\n'))).toContain('agents.assistant.connectors_required');
  });

  test('a trigger names a declared agent', () => {
    expect(errorPaths(swap('    agent: assistant\n    cron', '    agent: nobody\n    cron'))).toContain('triggers[0].agent');
  });
});

describe('builtin_agents (My Kortix switch)', () => {
  test('absent is valid: My Kortix stays on', () => {
    expect(check(GOLDEN).errors).toEqual([]);
  });

  test.each([['true'], ['false']])('my_kortix: %s is valid', (value) => {
    const { errors, warnings } = check(swap('agents:', `builtin_agents:\n  my_kortix: ${value}\nagents:`));
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('an unknown built-in is an error that lists the known ones', () => {
    const { errors } = check(swap('agents:', 'builtin_agents:\n  helper: true\nagents:'));
    expect(errors.map((issue) => issue.path)).toEqual(['builtin_agents.helper']);
    expect(errors[0]?.message).toContain('my_kortix');
  });

  test('a non-boolean value and a non-map are errors', () => {
    expect(errorPaths(swap('agents:', 'builtin_agents:\n  my_kortix: yes please\nagents:'))).toEqual(['builtin_agents.my_kortix']);
    expect(errorPaths(swap('agents:', 'builtin_agents: [my_kortix]\nagents:'))).toEqual(['builtin_agents']);
  });

  test('a declared `mykortix` agent is an error, like the old slug `meta`', () => {
    const declared = swap('agents:', 'agents:\n  mykortix:\n    prompt: hi');
    expect(errorPaths(declared)).toEqual(['agents.mykortix']);
    expect(check(declared).errors[0]?.message).toContain('reserved for My Kortix');
  });

  test('a declared `meta` agent is an error whether My Kortix is on, off or unset', () => {
    const declared = swap('agents:', 'agents:\n  meta:\n    prompt: hi');
    expect(errorPaths(declared)).toEqual(['agents.meta']);
    expect(check(declared).errors[0]?.message).toContain('reserved for My Kortix');
    expect(errorPaths(declared.replace('agents:', 'builtin_agents:\n  my_kortix: false\nagents:'))).toEqual(['agents.meta']);
    expect(errorPaths(declared.replace('agents:', 'builtin_agents:\n  my_kortix: true\nagents:'))).toEqual(['agents.meta']);
  });

  test('`default_agent: mykortix` is valid only when builtin_agents turns My Kortix on', () => {
    const withDefault = (builtin: string) => `default_agent: mykortix\n${builtin}agents:\n  worker:\n    prompt: hi\n`;
    expect(errorPaths(withDefault('builtin_agents:\n  my_kortix: true\n'))).toEqual([]);
    expect(errorPaths(withDefault(''))).toEqual(['default_agent']);
    expect(errorPaths(withDefault('builtin_agents:\n  my_kortix: false\n'))).toEqual(['default_agent']);
    expect(check(withDefault('')).errors[0]?.message).toContain('builtin_agents.my_kortix: true');
  });
});

describe('agents.<name>.workspace is obsolete', () => {
  test('every old shape validates with one fix-able warning and leaves the parsed agent without it', () => {
    for (const shape of ['workspace: { project_repository: true }', 'workspace: runtime', 'repository_access: false']) {
      const result = validateManifest(`agents:\n  worker:\n    prompt: hi\n    ${shape}\n`);
      expect(result.valid).toBe(true);
      expect(result.issues.some((issue) => issue.fix === 'agent-workspace')).toBe(true);
      const worker = (result.parsed?.agents as Record<string, Record<string, unknown>>).worker;
      expect(worker.workspace).toBeUndefined();
      expect(worker.repository_access).toBeUndefined();
    }
  });
});

describe('spaces (a channel with configurable tabs)', () => {
  test('golden has no space and stays valid', () => {
    expect(check(GOLDEN).errors).toEqual([]);
  });

  test('an agent may declare a space', () => {
    const yaml = swap('codemode: on', 'codemode: on\n    space: engineering');
    expect(check(yaml).errors).toEqual([]);
  });

  test('the old `domain` key is unknown', () => {
    const yaml = swap('codemode: on', 'codemode: on\n    domain: engineering');
    expect(errorPaths(yaml)).toContain('agents.assistant.domain');
    expect(errorPaths(swap('agents:', 'domains:\n  eng:\n    label: Eng\nagents:'))).toContain('domains');
  });

  test('a top-level spaces map with a header and every tab type is accepted', () => {
    const yaml = swap(
      'agents:',
      [
        'spaces:',
        '  eng:',
        '    label: Engineering',
        '    description: Ship the product.',
        '    order: 1',
        '    header: [agents, members, needs_you, new_session, ask_my_kortix]',
        '    tabs:',
        '      - type: goals',
        '      - type: apps',
        '      - type: artifacts',
        '      - type: files',
        '        path: docs',
        '      - type: board',
        '        label: Overview',
        '        blocks:',
        '          - type: text',
        '            text: Welcome',
        '          - type: iframe',
        '            url: https://example.com',
        '      - type: app',
        '        app: dashboard',
        '      - type: artifact',
        '        artifact: 00000000-0000-4000-8000-000000000001',
        '      - type: link',
        '        label: Status',
        '        url: https://status.example.com',
        '        embed: true',
        'agents:',
      ].join('\n'),
    );
    expect(check(yaml).errors).toEqual([]);
  });

  test('a non-string agent space is an error', () => {
    expect(errorPaths(swap('codemode: on', 'codemode: on\n    space: 42'))).toContain('agents.assistant.space');
  });

  test('an invalid agent space slug is an error', () => {
    expect(errorPaths(swap('codemode: on', 'codemode: on\n    space: "Not A Slug"'))).toContain('agents.assistant.space');
  });

  test('an unknown key inside a space is an error', () => {
    expect(errorPaths(swap('agents:', 'spaces:\n  eng:\n    color: red\nagents:'))).toContain('spaces.eng.color');
  });

  test('space-level blocks moved into a board tab', () => {
    expect(errorPaths(swap('agents:', 'spaces:\n  eng:\n    blocks: []\nagents:'))).toContain('spaces.eng.blocks');
  });

  test('a non-numeric space order is an error', () => {
    expect(errorPaths(swap('agents:', 'spaces:\n  eng:\n    order: soon\nagents:'))).toContain('spaces.eng.order');
  });

  test('an unknown header item is an error', () => {
    expect(errorPaths(swap('agents:', 'spaces:\n  eng:\n    header: [weather]\nagents:'))).toContain('spaces.eng.header[0]');
  });

  test('an unknown tab type is an error', () => {
    expect(errorPaths(swap('agents:', 'spaces:\n  eng:\n    tabs:\n      - type: video\nagents:'))).toContain('spaces.eng.tabs[0].type');
  });

  test('a pinned tab without its target is an error', () => {
    const tab = (body: string) => swap('agents:', `spaces:\n  eng:\n    tabs:\n      - ${body}\nagents:`);
    expect(errorPaths(tab('type: app'))).toContain('spaces.eng.tabs[0].app');
    expect(errorPaths(tab('type: artifact'))).toContain('spaces.eng.tabs[0].artifact');
    expect(errorPaths(tab('type: link'))).toContain('spaces.eng.tabs[0].url');
    expect(errorPaths(tab('type: files'))).toContain('spaces.eng.tabs[0].path');
  });

  test('a link tab needs an http(s) url', () => {
    const yaml = swap('agents:', 'spaces:\n  eng:\n    tabs:\n      - type: link\n        url: javascript:alert(1)\nagents:');
    expect(errorPaths(yaml)).toContain('spaces.eng.tabs[0].url');
  });

  test('an unknown tab key is an error', () => {
    const yaml = swap('agents:', 'spaces:\n  eng:\n    tabs:\n      - type: goals\n        color: red\nagents:');
    expect(errorPaths(yaml)).toContain('spaces.eng.tabs[0].color');
  });

  test('an invalid board block type is an error', () => {
    const yaml = swap('agents:', 'spaces:\n  eng:\n    tabs:\n      - type: board\n        blocks:\n          - type: video\nagents:');
    expect(errorPaths(yaml)).toContain('spaces.eng.tabs[0].blocks[0].type');
  });

  test('a space slug is at most 63 characters', () => {
    const long = 'a'.repeat(64);
    expect(errorPaths(swap('agents:', `spaces:\n  ${long}:\n    label: Long\nagents:`))).toContain(`spaces.${long}`);
    expect(check(swap('agents:', `spaces:\n  ${'a'.repeat(63)}:\n    label: Ok\nagents:`)).errors).toEqual([]);
    expect(errorPaths(swap('codemode: on', `codemode: on\n    space: ${long}`))).toContain('agents.assistant.space');
  });
});

describe('"*" is the canonical "every" value; `all` stays its alias', () => {
  test('tools: "*", ["*"] and ALL are every tool, like `all`', () => {
    expect(check(swap('    tools: all\n', '    tools: "*"\n')).errors).toEqual([]);
    expect(check(swap('    tools: all\n', '    tools: ["*"]\n')).errors).toEqual([]);
    expect(check(swap('    tools: all\n', '    tools: [bash, "*"]\n')).errors).toEqual([]);
    expect(check(swap('    tools: all\n', '    tools: ALL\n')).errors).toEqual([]);
    expect(check(GOLDEN).errors).toEqual([]);
  });

  test('every grant takes "*" and `all`', () => {
    for (const key of ['skills', 'connectors']) {
      expect(check(swap(`    ${key}: all\n`, `    ${key}: "*"\n`)).errors).toEqual([]);
      expect(check(swap(`    ${key}: all\n`, `    ${key}: ["*"]\n`)).errors).toEqual([]);
    }
    for (const [from, key] of [['subagents: [researcher]', 'subagents'], ['commands: [weekly-report, summarize]', 'commands'], ['extensions: [audit, web-access]', 'extensions'], ['secrets: [HELPDESK_TOKEN]', 'secrets'], ['kortix_permissions: [project.session.start]', 'kortix_permissions']] as const) {
      expect(check(swap(from, `${key}: "*"`)).errors).toEqual([]);
      expect(check(swap(from, `${key}: all`)).errors).toEqual([]);
    }
  });

  test('a list with "*" and other names warns that the other names do nothing', () => {
    const tools = check(swap('    tools: all\n', '    tools: [bash, "*"]\n')).warnings.find((i) => i.path === 'agents.assistant.tools');
    expect(tools?.message).toBe('"*" grants every name, so the other entries do nothing: bash. Write `"*"` alone.');
    const skills = check(swap('    skills: all\n', '    skills: ["*", typo]\n')).warnings.find((i) => i.path === 'agents.assistant.skills');
    expect(skills?.message).toBe('"*" grants every name, so the other entries do nothing: typo. Write `"*"` alone.');
    expect(check(swap('    skills: all\n', '    skills: ["*"]\n')).warnings.filter((i) => i.path === 'agents.assistant.skills')).toEqual([]);
  });

  test('a wrong tools value names "*" first', () => {
    const issue = check(swap('    tools: all\n', '    tools: everything\n')).errors.find((i) => i.path === 'agents.assistant.tools');
    expect(issue?.message).toBe('tools must be `"*"` (every tool), `none`, a list of tool names, or `{ exclude: [names] }`.');
  });

  test('an agent without tools is told to write tools: "*"', () => {
    const warning = check(swap('    tools: all\n', '')).warnings.find((i) => i.path === 'agents.assistant.tools');
    expect(warning?.message).toContain('Write `tools: "*"`');
  });

  test('permission: "*" / all, and a rule value "*" / all, mean allow', () => {
    expect(check(swap('    permission:\n      bash:\n        "*": allow\n        "git push *": ask\n      external_directory: deny\n', '    permission: "*"\n')).errors).toEqual([]);
    expect(check(swap('    permission:\n      bash:\n        "*": allow\n        "git push *": ask\n      external_directory: deny\n', '    permission: all\n')).errors).toEqual([]);
    expect(check(swap('        "*": allow\n', '        "*": all\n')).errors).toEqual([]);
    expect(check(swap('      external_directory: deny\n', '      external_directory: deny\n      edit: "*"\n')).errors).toEqual([]);
    expect(errorPaths(swap('      external_directory: deny', '      external_directory: maybe'))).toContain('agents.assistant.permission.external_directory');
  });

  test('a bare * (a YAML alias) tells you to quote it, with the line', () => {
    const result = validateManifest(swap('    tools: all\n', '    tools: *\n'));
    expect(result.valid).toBe(false);
    const issue = result.issues[0]!;
    expect(issue.path).toBe('<yaml>');
    expect(issue.message).toContain('YAML reads a bare `*` as an alias. Quote it: `tools: "*"`');
    expect(issue.line).toBe(GOLDEN.split('\n').findIndex((line) => line === '    tools: all') + 1);
    expect(validateManifest('agents:\n  a:\n    tools:\n      - *\n').issues[0]!.message).toContain('Quote it: `- "*"`');
  });
});

describe('agents.<name>.run: a program agent', () => {
  const yaml = (block: string) => `agents:\n  janitor:\n${block}`;

  test('is valid with run alone, and with run beside workspace and grants', () => {
    expect(check(yaml('    run: pnpm tsx agents/janitor.ts\n')).errors).toEqual([]);
    expect(check(yaml('    run: node janitor.js\n    secrets: [GITHUB_TOKEN]\n    workspace:\n      setup: [pnpm install]\n')).errors).toEqual([]);
    expect((validateManifest(yaml('    run: "  node janitor.js "\n')).parsed?.agents as any).janitor.run).toBe('  node janitor.js ');
  });

  test('must be a non-empty command', () => {
    expect(errorPaths(yaml('    run: ""\n'))).toEqual(['agents.janitor.run']);
    expect(errorPaths(yaml('    run: [node, x.js]\n'))).toEqual(['agents.janitor.run']);
    expect(errorPaths(yaml(`    run: ${'x'.repeat(4097)}\n`))).toEqual(['agents.janitor.run']);
  });

  test('refuses a model, a prompt and a prompt file: a program agent has no model', () => {
    expect(errorPaths(yaml('    run: node x.js\n    model: kortix/kimi\n'))).toEqual(['agents.janitor.model']);
    expect(errorPaths(yaml('    run: node x.js\n    prompt: be nice\n'))).toEqual(['agents.janitor.prompt']);
    expect(errorPaths(yaml('    run: node x.js\n    prompt_file: agents/x.md\n'))).toEqual(['agents.janitor.prompt_file']);
  });

  test('warns on a model-only key: it has no effect', () => {
    const { errors, warnings } = check(yaml('    run: node x.js\n    codemode: off\n    variant: high\n'));
    expect(errors).toEqual([]);
    const ignored = warnings.filter((issue) => issue.message.includes('program agent'));
    expect(ignored.map((issue) => issue.path).sort()).toEqual(['agents.janitor.codemode', 'agents.janitor.variant']);
  });
});

describe('program agents: timeout and trigger input', () => {
  const base = (agentExtra: string, triggers: string) =>
    `agents:\n  janitor:\n    run: node j.js\n${agentExtra}  writer:\n    prompt: Write.\n    tools: "*"\ntriggers:\n${triggers}`;

  test('timeout is a duration from 1s to 6h, only on a program agent', () => {
    expect(check(base('    timeout: 45m\n', '')).errors).toEqual([]);
    expect(errorPaths(base('    timeout: 7h\n', ''))).toEqual(['agents.janitor.timeout']);
    expect(errorPaths(base('    timeout: soon\n', ''))).toEqual(['agents.janitor.timeout']);
    expect(errorPaths(`agents:\n  writer:\n    prompt: Write.\n    tools: "*"\n    timeout: 5m\n`)).toEqual(['agents.writer.timeout']);
  });

  test('a trigger of a program agent may omit prompt; a model agent still needs one', () => {
    const hourly = (agent: string) => `  - slug: hourly\n    on: { every: 1h }\n    run: { agent: ${agent} }\n`;
    expect(check(base('', hourly('janitor'))).errors).toEqual([]);
    expect(errorPaths(base('', hourly('writer')))).toEqual(['triggers[0].prompt']);
  });

  test('default_agent decides when the trigger names no agent', () => {
    const yaml = `default_agent: janitor\n${base('', '  - slug: hourly\n    on: { every: 1h }\n    run: {}\n')}`;
    expect(check(yaml).errors).toEqual([]);
  });

  test('run.payload on an agent run is a table of static input', () => {
    const t = (payload: string) => `  - slug: nightly\n    on: { cron: "0 3 * * *" }\n    run: { agent: janitor, payload: ${payload} }\n`;
    expect(check(base('', t('{ days: 30, mode: full }'))).errors).toEqual([]);
    expect(errorPaths(base('', t('[1, 2]')))).toEqual(['triggers[0].payload']);
  });
});

describe('agents.<name>.title', () => {
  const titled = (value: string) => swap("  assistant:\n    description: The project's main agent.\n", `  assistant:\n    title: ${value}\n    description: The project's main agent.\n`);

  test('a display name is valid and keeps its casing in the parsed block', () => {
    const yaml = titled('"GitHub PR Reviewer"');
    expect(check(yaml).errors).toEqual([]);
    const agents = validateManifest(yaml).parsed?.agents as Record<string, { title?: string }> | undefined;
    expect(agents?.assistant?.title).toBe('GitHub PR Reviewer');
  });

  test('a blank, too long or non-string title is an error at agents.<name>.title', () => {
    expect(errorPaths(titled('"  "'))).toContain('agents.assistant.title');
    expect(errorPaths(titled(`"${'x'.repeat(81)}"`))).toContain('agents.assistant.title');
    expect(errorPaths(titled('42'))).toContain('agents.assistant.title');
    expect(errorPaths(titled('[a, b]'))).toContain('agents.assistant.title');
  });
});

describe('primary agent count', () => {
  const manifest = (primary: number, extra = '') =>
    `agents:\n${Array.from({ length: primary }, (_, i) => `  a${i}:\n    primary: true\n    prompt: hi\n    tools: "*"\n`).join('')}${extra}`;
  const tierWarnings = (yaml: string) =>
    validateManifest(yaml).issues.filter((i: ManifestIssue) => i.path === 'agents' && i.severity === 'warning');

  test('7 primary agents pass quietly', () => {
    expect(tierWarnings(manifest(7))).toEqual([]);
  });

  test('8 primary agents warn once on agents, naming the count and the fix', () => {
    const warnings = tierWarnings(manifest(8));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('8 agents');
    expect(warnings[0]!.message).toContain('delete primary: true');
  });

  test('the deprecated `mode: primary` counts as primary: true', () => {
    expect(tierWarnings(manifest(7, '  old:\n    mode: primary\n    prompt: hi\n    tools: "*"\n'))).toHaveLength(1);
  });

  test('a disabled primary agent and a background agent do not count', () => {
    const extra = '  off:\n    primary: true\n    enabled: false\n    prompt: hi\n    tools: "*"\n  loop:\n    prompt: hi\n    tools: "*"\n';
    expect(tierWarnings(manifest(7, extra))).toEqual([]);
  });
});

describe('mode restricts nothing', () => {
  const yaml = [
    'default_agent: helper',
    'agents:',
    '  lead:',
    '    mode: primary',
    '    prompt: Lead.',
    '    tools: "*"',
    '    subagents: [helper, side]',
    '  helper:',
    '    mode: subagent',
    '    prompt: Help.',
    '    tools: "*"',
    '    subagents: [lead]',
    '  side:',
    '    mode: all',
    '    hidden: true',
    '    prompt: Side.',
    '    tools: "*"',
    '',
  ].join('\n');

  test('a subagent default and a primary agent in a subagents list are no error; each mode and hidden line warns', () => {
    const result = validateManifest(yaml);
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(result.issues.filter((i) => i.severity === 'warning').map((i) => [i.path, i.fix])).toEqual([
      ['agents.lead.mode', 'agent-mode-primary'],
      ['agents.helper.mode', 'agent-mode'],
      ['agents.side.mode', 'agent-mode'],
      ['agents.side.hidden', 'agent-hidden'],
    ]);
    expect(result.parsed?.agents).toMatchObject({ lead: { primary: true }, helper: { prompt: 'Help.' } });
    expect((result.parsed?.agents as Record<string, Record<string, unknown>>).helper!.mode).toBeUndefined();
  });

  test('`primary` must be a boolean', () => {
    expect(errorPaths(yaml.replace('    mode: primary\n', '    primary: yes please\n'))).toContain('agents.lead.primary');
  });
});
