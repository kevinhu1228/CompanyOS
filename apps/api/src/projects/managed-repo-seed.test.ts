import { describe, expect, test } from 'bun:test';
import {
  ManagedRepoSeedError,
  buildManagedRepoSeedState,
  isRepoNotYetReachableError,
  pushVerifiedSeed,
  readManagedRepoSeedState,
} from './managed-repo-seed';

const PROJECT_ID = '514f25cd-1c15-4104-8d2b-0aae00c949f6';

function captureErrorLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.error = original;
    },
  };
}

describe('pushVerifiedSeed', () => {
  test('resolves when the default branch exists after the push', async () => {
    const calls: string[] = [];
    await pushVerifiedSeed({
      projectId: PROJECT_ID,
      branch: 'main',
      push: async () => {
        calls.push('push');
      },
      remoteHasBranch: async () => {
        calls.push('verify');
        return true;
      },
    });
    expect(calls).toEqual(['push', 'verify']);
  });

  test('rejects when the push reports success but the default branch is still missing', async () => {
    const log = captureErrorLogs();
    try {
      const promise = pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {},
        remoteHasBranch: async () => false,
      });
      await expect(promise).rejects.toThrow(ManagedRepoSeedError);
    } finally {
      log.restore();
    }
  });

  test('names the project id, the branch and the verify stage in the failure', async () => {
    const log = captureErrorLogs();
    let caught: unknown;
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'trunk',
        push: async () => {},
        remoteHasBranch: async () => false,
      });
    } catch (error) {
      caught = error;
    } finally {
      log.restore();
    }
    expect(caught).toBeInstanceOf(ManagedRepoSeedError);
    const error = caught as ManagedRepoSeedError;
    expect(error.projectId).toBe(PROJECT_ID);
    expect(error.stage).toBe('verify');
    expect(error.message).toContain(PROJECT_ID);
    expect(error.message).toContain('trunk');
  });

  test('logs the swallowed-until-now verification failure with the project id', async () => {
    const log = captureErrorLogs();
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {},
        remoteHasBranch: async () => false,
      }).catch(() => {});
    } finally {
      log.restore();
    }
    expect(log.lines.some((line) => line.includes(PROJECT_ID))).toBe(true);
    expect(log.lines.some((line) => line.includes('[managed-repo-seed]'))).toBe(true);
  });

  test('retries the push once, bounded, when the branch is still missing', async () => {
    let pushes = 0;
    await pushVerifiedSeed({
      projectId: PROJECT_ID,
      branch: 'main',
      push: async () => {
        pushes += 1;
      },
      remoteHasBranch: async () => pushes >= 2,
    });
    expect(pushes).toBe(2);
  });

  test('stops after the attempt bound instead of pushing forever', async () => {
    let pushes = 0;
    const log = captureErrorLogs();
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {
          pushes += 1;
        },
        remoteHasBranch: async () => false,
      }).catch(() => {});
    } finally {
      log.restore();
    }
    expect(pushes).toBe(2);
  });

  test('surfaces a push failure as a push-stage error carrying the git detail', async () => {
    const log = captureErrorLogs();
    let caught: unknown;
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {
          throw new Error('commit to repo#main failed: 503');
        },
        remoteHasBranch: async () => false,
      });
    } catch (error) {
      caught = error;
    } finally {
      log.restore();
    }
    expect((caught as ManagedRepoSeedError).stage).toBe('push');
    expect((caught as ManagedRepoSeedError).message).toContain('503');
  });

  test('fails closed when the verification check itself cannot answer', async () => {
    const log = captureErrorLogs();
    let caught: unknown;
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {},
        remoteHasBranch: async () => {
          throw new Error('ls-remote timed out');
        },
      });
    } catch (error) {
      caught = error;
    } finally {
      log.restore();
    }
    expect((caught as ManagedRepoSeedError).stage).toBe('verify');
    expect((caught as ManagedRepoSeedError).message).toContain('ls-remote timed out');
  });
});

describe('managed repo seed state', () => {
  test('records a completed seed', () => {
    const state = buildManagedRepoSeedState({
      seeded: true,
      expected: true,
      reason: 'seeded',
      at: '2026-07-30T00:00:00.000Z',
    });
    expect(state).toEqual({
      seeded: true,
      expected: true,
      reason: 'seeded',
      at: '2026-07-30T00:00:00.000Z',
    });
  });

  test('records an explicit caller opt-out as expected false', () => {
    const state = buildManagedRepoSeedState({
      seeded: false,
      expected: false,
      reason: 'caller_opted_out',
      at: '2026-07-30T00:00:00.000Z',
    });
    expect(state.seeded).toBe(false);
    expect(state.expected).toBe(false);
    expect(state.reason).toBe('caller_opted_out');
  });

  test('reads the state back off project metadata', () => {
    const metadata = {
      git: {
        managed: true,
        seed: {
          seeded: false,
          expected: false,
          reason: 'caller_opted_out',
          at: '2026-07-30T00:00:00.000Z',
        },
      },
    };
    expect(readManagedRepoSeedState(metadata)).toEqual({
      seeded: false,
      expected: false,
      reason: 'caller_opted_out',
      at: '2026-07-30T00:00:00.000Z',
    });
  });

  test('returns null for a project that predates seed-state recording', () => {
    expect(readManagedRepoSeedState({ git: { managed: true } })).toBeNull();
    expect(readManagedRepoSeedState(null)).toBeNull();
    expect(readManagedRepoSeedState({ git: { seed: 'yes' } })).toBeNull();
  });
});

describe('pushVerifiedSeed: freshly created repo not yet reachable over git', () => {
  const NOT_FOUND = new Error(
    "git seed failed — remote: Repository not found.\nfatal: repository 'https://example.test/org/repo.git/' not found",
  );

  test('classifies the propagation signatures and nothing else', () => {
    expect(isRepoNotYetReachableError(NOT_FOUND)).toBe(true);
    expect(isRepoNotYetReachableError(new Error('error: RPC failed; HTTP 404 curl 22 The requested URL returned error: 404'))).toBe(true);
    expect(isRepoNotYetReachableError(new Error('remote: Write access to repository not granted.'))).toBe(true);
    expect(isRepoNotYetReachableError(new Error('commit to repo#main failed: 503'))).toBe(false);
    expect(isRepoNotYetReachableError(new Error('Authentication failed'))).toBe(false);
    expect(isRepoNotYetReachableError(undefined)).toBe(false);
  });

  test('backs off and succeeds once the repo becomes reachable', async () => {
    let pushes = 0;
    const waits: number[] = [];
    await pushVerifiedSeed({
      projectId: PROJECT_ID,
      branch: 'main',
      push: async () => {
        pushes += 1;
        if (pushes <= 4) throw NOT_FOUND;
      },
      remoteHasBranch: async () => pushes >= 5,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(pushes).toBe(5);
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
  });

  test('a repo that never becomes reachable still fails as a push-stage error, inside the window', async () => {
    let pushes = 0;
    const waits: number[] = [];
    const log = captureErrorLogs();
    let caught: unknown;
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {
          pushes += 1;
          throw NOT_FOUND;
        },
        remoteHasBranch: async () => false,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
    } catch (error) {
      caught = error;
    } finally {
      log.restore();
    }
    expect(caught).toBeInstanceOf(ManagedRepoSeedError);
    expect((caught as ManagedRepoSeedError).stage).toBe('push');
    expect(pushes).toBe(waits.length + 1);
    const total = waits.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(30_000);
    expect(total).toBeLessThanOrEqual(45_000);
  });

  test('other push errors keep failing fast without sleeping', async () => {
    let pushes = 0;
    let slept = 0;
    const log = captureErrorLogs();
    try {
      await pushVerifiedSeed({
        projectId: PROJECT_ID,
        branch: 'main',
        push: async () => {
          pushes += 1;
          throw new Error('commit to repo#main failed: 503');
        },
        remoteHasBranch: async () => false,
        sleep: async () => {
          slept += 1;
        },
      }).catch(() => {});
    } finally {
      log.restore();
    }
    expect(pushes).toBe(2);
    expect(slept).toBe(0);
  });

  test('a retry that finds the branch already on the remote does not push again', async () => {
    let pushes = 0;
    await pushVerifiedSeed({
      projectId: PROJECT_ID,
      branch: 'main',
      push: async () => {
        pushes += 1;
        throw new Error('! [rejected] main -> main (fetch first)');
      },
      remoteHasBranch: async () => pushes >= 1,
      sleep: async () => {},
    });
    expect(pushes).toBe(1);
  });
});
