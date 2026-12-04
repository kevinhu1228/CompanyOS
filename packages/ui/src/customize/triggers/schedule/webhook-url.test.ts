import { describe, expect, test } from 'bun:test';

import { slugify } from './trigger-composer-logic';
import { apiRootFromBackendUrl, webhookUrlFor, webhookUrlRoot } from './webhook-url';

describe('a new webhook shows the address the API will give it', () => {
  test('the root comes from a saved webhook of the workspace when there is one', () => {
    const saved = 'https://hooks.example.test/v1/webhooks/workspaces/w1/old-hook';
    expect(webhookUrlRoot([null, saved], 'http://localhost:8008/v1', 'http://localhost:3000')).toBe(
      'https://hooks.example.test',
    );
    // The permanent old path counts too.
    expect(webhookUrlRoot(['https://api.example.test/v1/webhooks/projects/w1/x'], '/v1', 'https://app.example.test')).toBe(
      'https://api.example.test',
    );
  });

  test('else the browser API root: absolute or root-relative, without /v1 or /v1/router', () => {
    expect(apiRootFromBackendUrl('https://api.example.test/v1/', 'https://app.example.test')).toBe('https://api.example.test');
    expect(apiRootFromBackendUrl('/v1', 'https://app.example.test')).toBe('https://app.example.test');
    expect(apiRootFromBackendUrl('https://api.example.test/v1/router', 'x')).toBe('https://api.example.test');
    expect(webhookUrlRoot([], 'http://localhost:8008/v1', 'http://localhost:3000')).toBe('http://localhost:8008');
  });

  test('the slug is the one Create sends: the name, slugified', () => {
    expect(webhookUrlFor('https://api.example.test', 'w1', slugify('Deploy hook!'))).toBe(
      'https://api.example.test/v1/webhooks/workspaces/w1/deploy-hook',
    );
  });
});

test("the server's own webhook base wins over a saved webhook and the browser's API", () => {
  expect(webhookUrlRoot(
    ['https://old.example.test/v1/webhooks/workspaces/w1/old-hook'],
    '/v1',
    'https://app.example.test',
    'https://api.example.test/v1/webhooks/workspaces/w1/',
  )).toBe('https://api.example.test');
});
