import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

/**
 * `kortix connectors call --secrets-to <file>` keeps a call's `caller_only`
 * values (a Kortix Vault password, a 2FA code) out of stdout, which an agent
 * harness stores in the session transcript. The values go to a 0600 file.
 */

const CLI_ROOT = resolve(import.meta.dir, '..', '..');
const CLI_ENTRY = join(CLI_ROOT, 'src', 'index.ts');
const PROJECT_ID = 'proj-test-1234';
// Quotes and a backslash: the JSON-escaped copy inside the MCP text content must go too.
const PASSWORD = 'Pw"9\\zQ-synthetic';

/** A Kortix Vault get_item answer as the gateway returns it: structured output plus the same JSON as text. */
function vaultAnswer() {
  const structured = {
    id: 'item_0123456789',
    label: 'example.test (agent@example.test)',
    caller_only: { login: 'agent@example.test', password: PASSWORD },
  };
  return {
    ok: true,
    data: {
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured },
    },
    risk: 'read',
  };
}

describe('connectors call --secrets-to', () => {
  let server: ReturnType<typeof Bun.serve>;
  let workspace: string;
  let payload: unknown;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), 'kortix-secrets-to-'));
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } }),
    });
  });
  afterAll(() => {
    server.stop(true);
    rmSync(workspace, { recursive: true, force: true });
  });

  async function run(cmd: string[]) {
    const proc = Bun.spawn({
      cmd: [process.execPath, CLI_ENTRY, ...cmd],
      cwd: CLI_ROOT,
      env: {
        ...(process.env as Record<string, string>),
        KORTIX_TOKEN: 'session-agent-token',
        KORTIX_API_URL: `http://127.0.0.1:${server.port}/v1`,
        KORTIX_PROJECT_ID: PROJECT_ID,
        KORTIX_INTERNAL_WORKSPACE_ROOT: workspace,
        KORTIX_NO_UPDATE_CHECK: '1',
        KORTIX_DISABLE_SANDBOX_ENV_FILE: '1',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  }

  test('the secrets go to a 0600 file and no copy of them reaches stdout', async () => {
    payload = vaultAnswer();
    const file = join(workspace, 'secrets', 'login.json');
    const { code, stdout, stderr } = await run([
      'connectors', 'call', 'kortix-vault.get_item', '{"url":"https://example.test"}', '--secrets-to', file, '--project', PROJECT_ID,
    ]);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ login: 'agent@example.test', password: PASSWORD });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    expect(stdout).not.toContain('Pw');
    expect(stdout).not.toContain('agent@example.test');
    const printed = JSON.parse(stdout);
    expect(printed.data.result.structuredContent).toEqual({
      id: 'item_0123456789',
      label: 'example.test ([saved to ' + file + '])',
      caller_only: { saved_to: file, keys: ['login', 'password'] },
    });
    // The text copy stays valid JSON, with the mark where each secret was.
    const mark = `[saved to ${file}]`;
    expect(JSON.parse(printed.data.result.content[0].text).caller_only).toEqual({ login: mark, password: mark });
  });

  test('a result without caller_only prints unchanged and writes no file', async () => {
    payload = { ok: true, data: { jsonrpc: '2.0', id: 1, result: { structuredContent: { owner: 'agent worker', items: [] } } } };
    const file = join(workspace, 'none.json');
    const { code, stdout } = await run(['connectors', 'call', 'kortix-vault.list_items', '--secrets-to', file, '--project', PROJECT_ID]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(payload);
    expect(existsSync(file)).toBe(false);
  });

  test('--secrets-to without a path is a usage error', async () => {
    payload = vaultAnswer();
    const { code, stdout } = await run(['connectors', 'call', 'kortix-vault.get_item', '--secrets-to', '--project', PROJECT_ID]);
    expect(code).toBe(1);
    expect(JSON.parse(stdout)).toMatchObject({ ok: false, code: 'USAGE' });
  });
});
