/**
 * How many entries each kortix.yaml collection may declare. Every reader
 * applies them: `validateManifest`, `parseManifestText` and the `imports:`
 * merge. A file past one is not read, as a YAML syntax error is not.
 */

import { isMap, isSeq, type Document } from 'yaml';

/**
 * The most entries a collection of kortix.yaml may declare, imports merged.
 * The compile writes each agent's grants out by name, so its output grows with
 * agents × (agents + skills + extensions + commands): at these limits, with
 * every grant `all`, 3.4 MB compiled in 41 ms (Bun 1.4.3, Apple M-series).
 * Prod's largest kortix.yaml (2026-11-30) declared 59 agents, 17 commands,
 * 144 skills, 3 extensions, 157 tools, 101 triggers, 54 connectors, 72 apps.
 */
export const MANIFEST_COLLECTION_LIMITS = {
  agents: 250,
  commands: 250,
  skills: 500,
  extensions: 100,
  tools: 1000,
  triggers: 1000,
  connectors: 500,
  apps: 500,
  // As many as agents: the rewrite of an older file can give each agent an environment of its own.
  environments: 250,
  spaces: 100,
} as const;

/**
 * Older keys a deprecation rewrite turns into a collection's entries
 * (`./deprecations.ts`): they count toward that collection's limit, so the
 * rewrite never runs on more than the limit allows.
 */
const COLLECTION_SOURCES: Partial<Record<keyof typeof MANIFEST_COLLECTION_LIMITS, ReadonlyArray<readonly string[]>>> = {
  environments: [['sandboxes'], ['sandbox', 'templates']],
};

/** The entries of a list or map, as a parsed value or a YAML node; 0 for anything else. */
function entryCount(value: unknown): number {
  if (isMap(value) || isSeq(value)) return value.items.length;
  if (Array.isArray(value)) return value.length;
  return value !== null && typeof value === 'object' ? Object.keys(value).length : 0;
}

/** The value at `path` of a parsed manifest, or the node at `path` of a YAML document. */
function at(source: Record<string, unknown> | Document, path: readonly string[]): unknown {
  if (isDocument(source)) return source.getIn(path, true);
  let value: unknown = source;
  for (const step of path) value = value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[step] : undefined;
  return value;
}

function isDocument(source: unknown): source is Document {
  return source !== null && typeof source === 'object' && typeof (source as Document).getIn === 'function' && 'contents' in (source as object);
}

/**
 * An error for each collection past `MANIFEST_COLLECTION_LIMITS`, its older
 * keys (`COLLECTION_SOURCES`) counted in. `source` is a parsed manifest or a
 * YAML document not yet converted: one count per collection either way.
 */
export function collectionLimitIssues(source: Record<string, unknown> | Document): Array<{ path: string; message: string; severity: 'error' }> {
  const issues: Array<{ path: string; message: string; severity: 'error' }> = [];
  for (const [key, limit] of Object.entries(MANIFEST_COLLECTION_LIMITS)) {
    let count = entryCount(at(source, [key]));
    for (const path of COLLECTION_SOURCES[key as keyof typeof MANIFEST_COLLECTION_LIMITS] ?? []) count += entryCount(at(source, path));
    if (count <= limit) continue;
    issues.push({
      path: key,
      message: `declares ${count.toLocaleString('en-US')} entries, more than the ${limit.toLocaleString('en-US')} kortix.yaml allows. Nothing in the file runs until it declares fewer.`,
      severity: 'error',
    });
  }
  return issues;
}
