/**
 * A session token on /v1/drives: in its person's own private session it acts
 * as that person; in any other session (shared, chat, scheduled, triggered)
 * it reaches only the folders the session mounts.
 */
import { describe, expect, test } from 'bun:test';
import { type SessionFacts, sessionFilesScope } from './service';

const ANA = '22222222-2222-4222-8222-222222222222';
const BOB = '33333333-3333-4333-8333-333333333333';
const PROJECT = '44444444-4444-4444-8444-444444444444';
const own: SessionFacts = { projectId: PROJECT, createdBy: ANA, visibility: 'private', origin: 'user', agentName: 'kortix', metadata: null };

describe('sessionFilesScope', () => {
  test('her own private session uses Files as her', () => {
    expect(sessionFilesScope(own, ANA)).toBe('person');
  });

  test('a shared, Slack or scheduled session reaches only its own folders', () => {
    expect(sessionFilesScope({ ...own, visibility: 'project' }, ANA)).toBe('session');
    expect(sessionFilesScope({ ...own, metadata: { source: 'slack' } }, ANA)).toBe('session');
    expect(sessionFilesScope({ ...own, origin: 'schedule' }, ANA)).toBe('session');
    expect(sessionFilesScope({ ...own, createdBy: null, origin: 'trigger' }, ANA)).toBe('session');
  });

  test('a private session another person could reach once (marked) never uses Files as her again', () => {
    expect(sessionFilesScope({ ...own, reachedByOthers: false, reachedByOthersAt: new Date('2026-12-04T00:00:00.000Z') }, ANA)).toBe('session');
    expect(sessionFilesScope({ ...own, reachedByOthers: false, reachedByOthersAt: '2026-12-04T00:00:00.000Z' }, ANA)).toBe('session');
    expect(sessionFilesScope({ ...own, reachedByOthers: false, reachedByOthersAt: null }, ANA)).toBe('person');
  });

  test('another person prompting her session never gets her folders', () => {
    expect(sessionFilesScope(own, BOB)).toBe('session');
    expect(sessionFilesScope(own, null)).toBe('session');
  });

  test('an unknown session is refused', () => {
    expect(sessionFilesScope(null, ANA)).toBeNull();
  });
});
