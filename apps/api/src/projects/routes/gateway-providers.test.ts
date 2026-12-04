/**
 * POST /{workspaceId}/gateway/providers/{providerId}/verify pings the provider
 * once after a budget admission and records no usage, so nothing else
 * releases that admission: the route releases it itself (KRTX-1843). Same
 * technique as gateway-playground.test.ts: the real route on the shared
 * `projectsApp`, its collaborators stubbed.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const PROJECT_ID = '00000000-0000-4000-a000-0000000290b0';
const ACCOUNT_ID = '00000000-0000-4000-a000-0000000290b1';

mock.module('../lib/access', () => ({
  loadProjectForUser: async () => ({
    userId: '00000000-0000-4000-a000-0000000290b2',
    row: { projectId: PROJECT_ID, accountId: ACCOUNT_ID },
    projectRole: 'owner',
    effectiveRole: 'owner',
  }),
  assertProjectCapability: async () => {},
}));

/** The next verification rejects with this instead of answering. */
let verifyThrows: Error | null = null;
mock.module('../../llm-gateway/provider-verify', () => ({
  verifyProviderConnection: async () => {
    if (verifyThrows) throw verifyThrows;
    return { status: 'verified', message: 'The provider accepted the key.' };
  },
}));

mock.module('../../llm-gateway/hooks', () => ({
  assertGatewayBudget: async () => 'admission-1',
  GatewayBudgetExceededError: class GatewayBudgetExceededError extends Error {},
}));

const releases: unknown[][] = [];
mock.module('../../llm-gateway/budgets', () => ({
  releaseBudgetReservation: (...args: unknown[]) => { releases.push(args); },
}));

mock.module('./product-events', () => ({ capturePersonEvent: () => {} }));

const { projectsApp } = await import('../lib/app');
(await import('./gateway-providers')).registerGatewayProvidersRoutes();

const verify = async () => projectsApp.request(`/${PROJECT_ID}/gateway/providers/anthropic/verify`, { method: 'POST' });

beforeEach(() => {
  verifyThrows = null;
  releases.length = 0;
});

describe('POST /:projectId/gateway/providers/:providerId/verify — its budget admission', () => {
  test('is released once the ping answers', async () => {
    const res = await verify();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('verified');
    expect(releases.map(([project, , session, id]) => [project, session, id])).toEqual([[PROJECT_ID, null, 'admission-1']]);
  });

  test('is released when the ping throws', async () => {
    verifyThrows = new Error('boom');
    await verify().catch(() => {});
    expect(releases.map(([project, , session, id]) => [project, session, id])).toEqual([[PROJECT_ID, null, 'admission-1']]);
  });
});
