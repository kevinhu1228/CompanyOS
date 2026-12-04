import { HTTPException } from 'hono/http-exception';

/** Validate every continuation before a caller attaches its credential. */
export function gitHostingNextPage(current: string, response: Response, body: unknown): string | null {
  const row = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const link = response.headers.get('link')?.split(',').find(part => /;\s*rel="?next"?(?:;|\s|$)/.test(part));
  const next = typeof row.next === 'string' ? row.next : link?.match(/<([^>]+)>/)?.[1];
  if (!next) return null;
  const source = new URL(current);
  const target = new URL(next, source);
  if (target.origin !== source.origin || target.pathname !== source.pathname || target.username || target.password || target.hash) throw new HTTPException(502, { message: 'Invalid Git hosting pagination URL' });
  return target.href;
}

export async function collectGitHostingPages(first: string, fetchPage: (url: string) => Promise<Response>): Promise<unknown[]> {
  let url: string | null = first;
  const values: unknown[] = [];
  for (let page = 0; url && page < 10; page++) {
    const response = await fetchPage(url);
    if (!response.ok) throw new HTTPException(502, { message: `Git hosting request failed (${response.status})` });
    const text = await response.text();
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) throw new HTTPException(502, { message: 'Git hosting response too large' });
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new HTTPException(502, { message: 'Invalid Git hosting response' }); }
    const row = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const items = Array.isArray(body) ? body : row.values;
    if (!Array.isArray(items)) throw new HTTPException(502, { message: 'Invalid Git hosting repository list' });
    values.push(...items);
    url = gitHostingNextPage(url, response, body);
  }
  if (url) throw new HTTPException(502, { message: 'Git hosting repository listing exceeds 10 pages; narrow repository access and retry' });
  return values;
}
