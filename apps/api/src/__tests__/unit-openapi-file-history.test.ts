/**
 * `GET /files/history` documents its 200 body in /v1/openapi.json, `source`
 * included, the same way `GET /commits` does: a client reads which store
 * answered (the config volume or git) from the spec, not from a guess.
 * Config Volume Plan P3.7 follow-up 2.
 */
import { expect, test } from 'bun:test';

import { app } from '../index';

type Schema = { type?: string; enum?: string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; $ref?: string };
type Doc = { paths: Record<string, Record<string, { responses?: Record<string, { content?: Record<string, { schema?: Schema }> }> }>> };

const spec = (await (await app.request('http://localhost/v1/openapi.json')).json()) as Doc;

test('GET /files/history: the 200 body is path, ref, commits, hasMore and source', () => {
  const paths = Object.keys(spec.paths).filter((path) => path.endsWith('/files/history'));
  expect(paths.length).toBeGreaterThan(0);
  for (const path of paths) {
    const body = spec.paths[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
    expect({ path, properties: Object.keys(body?.properties ?? {}).sort(), required: [...(body?.required ?? [])].sort() }).toEqual({
      path,
      properties: ['commits', 'hasMore', 'path', 'ref', 'source'],
      required: ['commits', 'hasMore', 'path', 'ref', 'source'],
    });
    expect(body?.properties?.source?.enum).toEqual(['config_volume', 'git']);
    expect(body?.properties?.commits?.items?.$ref).toBe('#/components/schemas/Commit');
  }
});
