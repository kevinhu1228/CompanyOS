/**
 * The manifest file: `kortix.yaml` (or `kortix.yml`), read and written as YAML.
 */

import { stringify as stringifyYaml, type Document } from 'yaml';
import { collectionLimitIssues } from './limits';
import { applyDeprecations } from './deprecations';
import { parseYamlDocument, TOO_LARGE, YAML_TEXT_MAX_CHARS, yamlTextValue, yamlValueTooLargeMessage } from './yaml-text';

export const MANIFEST_FILENAME = 'kortix.yaml';

/**
 * The manifest files a project may have, in resolution order (first present
 * wins). A configured path keeps its directory; its extension is replaced, so
 * a project row that still says `kortix.toml` finds its `kortix.yaml`.
 */
export function manifestCandidatePaths(configuredPath?: string | null): string[] {
  const stem = (configuredPath?.trim() || MANIFEST_FILENAME).replace(/\.(toml|ya?ml)$/i, '');
  return [`${stem}.yaml`, `${stem}.yml`];
}

/**
 * The error `parseManifestText` throws for text that is not YAML: a duplicate
 * key, a bad indent, an unclosed quote. Nothing in such a file can be read, so
 * the project runs in repair mode: only My Kortix, every project agent off.
 * `code` is the HTTP error code a route answers with (422).
 */
export class ManifestSyntaxError extends Error {
  readonly code = 'manifest_invalid';
  constructor(
    message: string,
    readonly line?: number,
    readonly column?: number,
  ) {
    super(message);
    this.name = 'ManifestSyntaxError';
  }
}

/**
 * The first line of a `yaml` parser message, without the source excerpt it
 * appends: "Map keys must be unique at line 54, column 3".
 */
export function yamlErrorSummary(message: string): string {
  const lines = message.split('\n');
  const summary = (lines[0] ?? message).trim().replace(/:$/, '');
  return summary + (bareStarHint(lines) ?? '');
}

/**
 * The fix for a bare `*`, which YAML reads as an alias with no name
 * ("Alias cannot be an empty string"): the excerpt line with the `*` quoted,
 * e.g. ': YAML reads a bare `*` as an alias. Quote it: `tools: "*"`'. Null for
 * any other error. The file is never repaired silently.
 */
function bareStarHint(lines: string[]): string | null {
  if (!lines[0]?.startsWith('Alias cannot be an empty string')) return null;
  // The parser's excerpt: the source line, then a caret line under the column.
  const caret = lines.findIndex((line) => /^\s*\^+\s*$/.test(line));
  const source = caret > 0 ? lines[caret - 1]! : undefined;
  const column = caret > 0 ? lines[caret]!.indexOf('^') : -1;
  if (source === undefined || source[column] !== '*') return null;
  // The line is file content: no control character reaches a terminal, and a long line is cut.
  const fixed = `${source.slice(0, column)}"*"${source.slice(column + 1)}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
  return `: YAML reads a bare \`*\` as an alias. Quote it: \`${fixed.length > 120 ? `${fixed.slice(0, 119)}…` : fixed}\``;
}

/** The `path` of the issue `validateManifest` reports for text that is not YAML. */
export const MANIFEST_SYNTAX_ISSUE_PATH = '<yaml>';

/** True for `ManifestSyntaxError`, also across two copies of this package. */
export function isManifestSyntaxError(err: unknown): err is ManifestSyntaxError {
  return err instanceof ManifestSyntaxError || (err as { name?: unknown } | null)?.name === 'ManifestSyntaxError';
}

/**
 * Parse manifest text into the object a reader uses: the LATEST shape, with
 * every deprecated shape rewritten (`./deprecations.ts`). Throws
 * `ManifestSyntaxError` for text that is not YAML. Each call returns an object
 * of its own: the caller may change it.
 */
export function parseManifestText(raw: string): Record<string, unknown> {
  const hit = parsedTexts.get(raw);
  if (hit) {
    // Re-insert: the Map's insertion order is the eviction order.
    parsedTexts.delete(raw);
    parsedTexts.set(raw, hit);
  }
  const parsed = hit?.parsed ?? rememberParse(raw, ...parseManifestTextOnce(raw));
  if ('error' in parsed) throw new ManifestSyntaxError(parsed.error.message, parsed.error.line, parsed.error.column);
  // A copy costs ~1/45 of a parse (252 KB: 0.4 ms against 18 ms).
  return structuredClone(parsed.value);
}

type ParsedText = { value: Record<string, unknown> } | { error: ManifestSyntaxError };

/**
 * The last manifest texts `parseManifestText` read, with their result. A parse
 * is a function of the text alone, and the API reads one project's file on many
 * requests (grants, triggers, agent lists). A hit is a lookup and a copy, a
 * miss a parse. Each entry costs its text plus the size of the value it keeps
 * (`yamlValueChars`: aliases written out), so the cache holds at most
 * `PARSED_TEXTS_MAX_COST` of both: about 70 MB for values of tiny keys, the
 * densest shape.
 */
const parsedTexts = new Map<string, { parsed: ParsedText; cost: number }>();
let parsedCost = 0;
const PARSED_TEXTS_MAX_COST = 2 * 1024 * 1024;

function rememberParse(raw: string, parsed: ParsedText, valueChars: number): ParsedText {
  const cost = raw.length + valueChars;
  if (cost > PARSED_TEXTS_MAX_COST) return parsed;
  parsedTexts.set(raw, { parsed, cost });
  parsedCost += cost;
  while (parsedCost > PARSED_TEXTS_MAX_COST) {
    const [oldest, entry] = parsedTexts.entries().next().value!;
    parsedCost -= entry.cost;
    parsedTexts.delete(oldest);
  }
  return parsed;
}

/** The parse of `raw`, and the size of the value it keeps (0 for an error). */
function parseManifestTextOnce(raw: string): [ParsedText, number] {
  const doc = parseYamlDocument(raw, { aliases: false });
  const error = doc.errors[0];
  if (error) {
    const pos = error.linePos?.[0];
    return [{ error: new ManifestSyntaxError(yamlErrorSummary(error.message), pos?.line, pos?.col) }, 0];
  }
  // A collection past its limit is not read: before the rewrite (it would run on every entry) and after it (it builds entries).
  const over = (source: Record<string, unknown> | Document) => {
    const [issue] = collectionLimitIssues(source);
    return issue ? { error: new ManifestSyntaxError(`\`${issue.path}\` ${issue.message}`) } : null;
  };
  const before = over(doc);
  if (before) return [before, 0];
  applyDeprecations(doc);
  const read = yamlTextValue(doc);
  if (read === TOO_LARGE) return [{ error: new ManifestSyntaxError(yamlValueTooLargeMessage(YAML_TEXT_MAX_CHARS)) }, 0];
  // An empty document parses to null; a scalar or list top level is not a manifest.
  const { value, chars } = read;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [{ value: {} }, 0];
  const after = over(value as Record<string, unknown>);
  if (after) return [after, 0];
  return [{ value: value as Record<string, unknown> }, chars];
}

/** Serialize a manifest object to YAML. Never with an alias: kortix.yaml's readers refuse one. */
export function serializeManifestObject(obj: Record<string, unknown>): string {
  return stringifyYaml(obj, { aliasDuplicateObjects: false });
}
