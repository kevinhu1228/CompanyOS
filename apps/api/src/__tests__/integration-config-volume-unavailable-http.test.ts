/**
 * Integration test (real Postgres, the real app, Platinum faked at `fetch`,
 * git from a local bare repository): when the provider fails a read of a
 * workspace served from its config volume, a route that answers from config
 * answers `503` with `code: "config_volume_unavailable"` and
 * `Retry-After: 10`, as the file routes do. Never a `500`, and no Sentry
 * event. The three routes of the workspace page that read the config summary
 * (`/detail`, `/secrets`, `/resource-grants`) answer `200` with what they
 * could read, as on a git failure: the page still renders. The config read
 * classifies the failure (the volume store), so a Drive route, whose reads
 * fail with the same provider error, keeps its own answer.
 *
 * The outage: every Platinum call answers `500`, which the volume client
 * reads as `503` (Platinum unavailable) with no resend. Cold: the manifest
 * of the version is not compiled yet, so the manifest read fails. Warm: the
 * manifest was compiled before the outage (no Platinum call), and the reads
 * of the files it names fail.
 *
 * The fixtures are `helpers/config-volume-readers.ts`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';

const { READER_ROUTES, V1, answer, readerFixtures } = await import('./helpers/config-volume-readers');
const { fakePlatinum } = await import('./helpers/fake-config-volume');
const { eq } = await import('drizzle-orm');
const { apps, drives } = await import('@kortix/db');
const { db } = await import('../shared/db');
const { ensureProjectDrive } = await import('../drives/service');
const sentry = await import('../lib/sentry');
type Workspace = Awaited<ReturnType<ReturnType<typeof readerFixtures>['workspace']>>;

const fake = fakePlatinum();
const fx = readerFixtures(fake, 'kortix-cv-unavailable-');
const captured = spyOn(sentry, 'captureException');

beforeAll(() => {
  if (!process.env.TEST_DATABASE_URL) throw new Error('Run through pnpm test -- --db-only integration-config-volume-unavailable-http');
  fx.install();
});
afterEach(() => {
  fake.clearFaults();
  captured.mockClear();
});
afterAll(() => {
  captured.mockRestore();
  fx.remove();
});

/** Every Platinum call from now on fails: `500`, read by the volume client as `503`. */
const outage = () => fake.inject(/./, 500, 'internal', Number.MAX_SAFE_INTEGER);

/** The parts of an answer this suite asserts: status, `Retry-After`, the code, the store a 200 names, and the git processes it started. */
async function readAs(w: Workspace, path: string) {
  const got = await fx.request(w, 'GET', path);
  const body = (() => {
    try {
      return JSON.parse(got.text) as { code?: string };
    } catch {
      return {};
    }
  })();
  return { ...answer(got), retryAfter: got.headers.get('Retry-After'), code: body.code ?? null, headers: got.headers, git: got.git };
}

const UNAVAILABLE = { status: 503, retryAfter: '10', code: 'config_volume_unavailable', git: 0 };

/** The routes of the workspace page that read the config summary: they answer what they could read. */
const isSummaryRoute = (name: string) => ['GET /detail:', 'GET /secrets:', 'GET /resource-grants:'].some((prefix) => name.startsWith(prefix));

/** Every other reader route, and the suites of evals at a volume version. */
const ROUTES: Array<[string, (w: Workspace) => string]> = [
  ...READER_ROUTES.filter(([name]) => !isSummaryRoute(name)),
  ['GET /evals?ref=<volume version>: the suites at that version', (w) => `/v1/projects/${w.projectId}/evals?ref=${V1}`],
];

describe('cold: the manifest read fails', () => {
  for (const [name, path] of ROUTES) {
    test(name, async () => {
      const w = await fx.workspace('on');
      outage();
      const got = await readAs(w, path(w));
      expect({ status: got.status, retryAfter: got.retryAfter, code: got.code, git: got.git }).toEqual(UNAVAILABLE);
      expect(captured).not.toHaveBeenCalled();
    });
  }

  test('GET /apps/:appId/agents: the agents whose apps grant names the App', async () => {
    const w = await fx.workspace('on');
    const [app] = await db
      .insert(apps)
      .values({ projectId: w.projectId, accountId: w.accountId, slug: 'synthetic-app', name: 'Synthetic', routeKey: `synthetic-${crypto.randomUUID().slice(0, 8)}`, accessMode: 'project' } as never)
      .returning({ appId: apps.appId });
    outage();
    const got = await readAs(w, `/v1/projects/${w.projectId}/apps/${app!.appId}/agents`);
    expect({ status: got.status, retryAfter: got.retryAfter, code: got.code, git: got.git }).toEqual(UNAVAILABLE);
    expect(captured).not.toHaveBeenCalled();
  });

  // As on a git failure: `/detail` names the failure in `X-Kortix-Repo-Status`; the other two list what they read.
  for (const [name, path] of READER_ROUTES.filter(([route]) => isSummaryRoute(route))) {
    test(`${name}: 200 with what it could read, as on a git failure`, async () => {
      const w = await fx.workspace('on');
      outage();
      const got = await readAs(w, path(w));
      const repoStatus = name.startsWith('GET /detail:') ? 'unavailable' : null;
      expect({ status: got.status, retryAfter: got.retryAfter, repoStatus: got.headers.get('X-Kortix-Repo-Status'), git: got.git }).toEqual({ status: 200, retryAfter: null, repoStatus, git: 0 });
      expect(captured).not.toHaveBeenCalled();
    });
  }
});

describe('warm: the manifest is compiled, the reads of the files it names fail', () => {
  const WARM: Array<[string, (w: Workspace) => string]> = [
    ['GET /agents/:name/config: the prompt file', (w) => `/v1/projects/${w.projectId}/agents/${w.side}-agent/config`],
    ['GET /capabilities: the SKILL.md descriptions', (w) => `/v1/projects/${w.projectId}/capabilities`],
    ['GET /evals/tasks: the task files', (w) => `/v1/projects/${w.projectId}/evals/tasks?suite=${w.side}-suite`],
  ];
  for (const [name, path] of WARM) {
    test(name, async () => {
      const w = await fx.workspace('on');
      expect((await readAs(w, path(w))).status).toBe(200);
      outage();
      const got = await readAs(w, path(w));
      expect({ status: got.status, retryAfter: got.retryAfter, code: got.code, git: got.git }).toEqual(UNAVAILABLE);
      expect(captured).not.toHaveBeenCalled();
    });
  }
});

test('a Drive route keeps its own 503 answer for the same provider failure', async () => {
  const w = await fx.workspace('on');
  const drive = await ensureProjectDrive(w.accountId, w.projectId);
  await db.update(drives).set({ platinumVolumeId: 'vol_synthetic_drive' }).where(eq(drives.driveId, drive.driveId));
  outage();
  const got = await fx.request(w, 'GET', `/v1/drives/${drive.driveId}/files/content?path=${encodeURIComponent('/Company/plan.md')}`);
  expect({ status: got.status, retryAfter: got.headers.get('Retry-After'), body: JSON.parse(got.text) }).toEqual({
    status: 503,
    retryAfter: null,
    body: { error: true, message: 'Drive storage is unavailable, try again shortly', status: 503, code: 'internal' },
  });
});
