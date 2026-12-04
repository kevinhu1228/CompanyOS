import { expect, test } from 'bun:test';
import { collectGitHostingPages } from './git-hosting-pages';
test('collects repositories on page two through GitHub Link and Bitbucket next', async () => {
  for (const bitbucket of [false, true]) {
    const rows = await collectGitHostingPages('https://api.example/repos', async url => url.includes('page=2') ? Response.json(bitbucket ? { values: ['page2'] } : ['page2']) : Response.json(bitbucket ? { values: ['page1'], next: 'https://api.example/repos?page=2' } : ['page1'], { headers: bitbucket ? {} : { link: '<https://api.example/repos?page=2>; rel="next"' } }));
    expect(rows).toEqual(['page1', 'page2']);
  }
});
test('blocks malicious continuations before a second credential-bearing request', async () => {
  for (const next of ['https://evil.example/repos', 'https://user@api.example/repos', 'https://api.example/other']) {
    let calls = 0;
    await expect(collectGitHostingPages('https://api.example/repos', async () => { calls++; return Response.json({ values: [], next }); })).rejects.toThrow('Invalid Git hosting pagination');
    expect(calls).toBe(1);
  }
});
test('fails explicitly instead of returning a truncated page cap', async () => {
  let calls = 0;
  await expect(collectGitHostingPages('https://api.example/repos', async () => { calls++; return Response.json({ values: ['repo'], next: `https://api.example/repos?page=${calls + 1}` }); })).rejects.toThrow('exceeds 10 pages');
  expect(calls).toBe(10);
});
