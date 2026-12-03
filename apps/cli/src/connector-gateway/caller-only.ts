/**
 * `--secrets-to <file>`: a call's `caller_only` values (a password, a 2FA
 * code, a one-time URL) go to a private file, never to stdout.
 *
 * In an agent session stdout is the tool output the harness keeps in the
 * session transcript, so a secret printed there stays in the transcript.
 * With the flag, the file holds the `caller_only` object as the tool returned
 * it (mode 0600), and every copy of each secret in the printed result (the
 * structured output and the MCP text content alike) reads
 * `[saved to <file>]`. The agent reads a value only where it is used, inside
 * a command: `agent-browser fill @e5 "$(jq -r .password <file>)"`.
 */
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const CALLER_ONLY_KEY = 'caller_only';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The first `caller_only` object in a call result, at any depth; null when there is none. */
export function callerOnlyOf(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = callerOnlyOf(item);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  const own = value[CALLER_ONLY_KEY];
  if (isRecord(own)) return own;
  for (const child of Object.values(value)) {
    const found = callerOnlyOf(child);
    if (found) return found;
  }
  return null;
}

/** Every string and number inside `value`, as text: the secrets to keep out of stdout. */
function secretsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value) out.push(value);
  } else if (typeof value === 'number') {
    out.push(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) secretsOf(item, out);
  } else if (isRecord(value)) {
    for (const child of Object.values(value)) secretsOf(child, out);
  }
  return out;
}

/** `text` with every copy of each secret, raw or JSON-escaped, replaced by `mark`. */
function redactText(text: string, secrets: readonly string[], mark: string): string {
  let result = text;
  for (const secret of secrets) {
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      if (form) result = result.split(form).join(mark);
    }
  }
  return result;
}

function redact(value: unknown, secrets: readonly string[], mark: string, saved: Record<string, unknown>): unknown {
  if (typeof value === 'string') return redactText(value, secrets, mark);
  if (Array.isArray(value)) return value.map((item) => redact(item, secrets, mark, saved));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = key === CALLER_ONLY_KEY && isRecord(child) ? saved : redact(child, secrets, mark, saved);
  }
  return out;
}

/**
 * Write the result's `caller_only` object to `path` (mode 0600, parent
 * directories created) and return the result with every secret in it
 * replaced. A result without `caller_only` comes back unchanged and writes
 * no file.
 */
export async function saveCallerOnly(result: unknown, path: string): Promise<unknown> {
  const callerOnly = callerOnlyOf(result);
  if (!callerOnly) return result;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(callerOnly, null, 2)}\n`, { mode: 0o600 });
  // `mode` applies only when the file is created: an existing file is narrowed too.
  await chmod(path, 0o600);
  const secrets = [...new Set(secretsOf(callerOnly))].sort((a, b) => b.length - a.length);
  return redact(result, secrets, `[saved to ${path}]`, { saved_to: path, keys: Object.keys(callerOnly) });
}
