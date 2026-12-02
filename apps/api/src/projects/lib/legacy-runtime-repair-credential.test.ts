import { describe, expect, test } from 'bun:test';

import {
  type ExpectedRunningAssets,
  type LegacyBootstrapDeps,
  REQUIRED_RUNTIME_CAPABILITIES,
  bootstrapLegacyRuntime,
  renderLegacyBootstrapScript,
} from './legacy-runtime-bootstrap';

/**
 * A repair may never depend on the credential of the box it is repairing.
 *
 * Measured on dev 2026-09-27: `legacy-runtime-sweep.ts --session <id> --force`
 * answered `failed (script failed at manifest)` / `manifest fetch from
 * <api> failed`, because the script authenticates its manifest fetch with the
 * box's own `KORTIX_SANDBOX_TOKEN`/`KORTIX_TOKEN` — and a session credential is
 * refused whenever its sandbox row is not `provisioning`/`active`
 * (repositories/account-tokens.ts). The same URL answered 200 from a laptop
 * with a PAT, and the identical `--force` run converged in 51 s once the row
 * had been flipped to `active` by hand.
 *
 * A repair path that only works when the box is already healthy is useless
 * exactly when it is needed.
 */
const LEGACY_HEALTH = { daemon: 'ok', status: 'ok', opencode: 'ok', runtimeReady: true };
const MANIFEST: ExpectedRunningAssets = {
  cli_sha256: 'c'.repeat(64),
  managed_skills_hash: 'm'.repeat(64),
  agent_sha256: 'a'.repeat(64),
};
/** A fully converged daemon under #7859's contract: capabilities present, `running` matching the manifest sha-to-sha, nothing pending, nothing pinned. */
const CURRENT_HEALTH = {
  daemon: 'ok',
  harness: { id: 'pi', version: null, state: 'ok', ready: true, error: null, session: { id: null, required: false }, turn: null, details: {} },
  capabilities: [...REQUIRED_RUNTIME_CAPABILITIES],
  uptime_s: 600,
  runtime: {
    build: 1788044234,
    components: { agent: 'current', opencode: 'current', cli: 'current', skills: 'current' },
    agentSwapPending: false,
    pinned: false,
    running: {
      cli_sha256: MANIFEST.cli_sha256,
      managed_skills_hash: MANIFEST.managed_skills_hash,
      agent_sha256: MANIFEST.agent_sha256,
    },
  },
};

const REPAIR_SECRET = 'kortix_pat_repair_synthetic';

interface Calls {
  execs: string[][];
  released: number;
}

function deps(over: Partial<LegacyBootstrapDeps>, calls: Calls): LegacyBootstrapDeps {
  const healths = [LEGACY_HEALTH, CURRENT_HEALTH];
  let i = 0;
  // The converge wait is a real clock loop: `sleep` must MOVE `now`, or the
  // budget never expires and the test hangs instead of failing.
  const clock = { t: 1_000_000 };
  return {
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    manifestBuild: async () => 1788044234,
    fetchHealth: async () => healths[Math.min(i++, healths.length - 1)],
    fetchTurnInFlight: async () => false,
    expectedRunningAssets: async () => MANIFEST,
    mintRepairToken: async () => ({
      secret: REPAIR_SECRET,
      release: async () => {
        calls.released += 1;
      },
    }),
    exec: async (cmd) => {
      calls.execs.push(cmd);
      return {
        exitCode: 0,
        stdout: '{"ok":true,"stage":"relaunched","agent_sha256":"a","entrypoint_sha256":"e"}\n',
        stderr: '',
      };
    },
    patchMetadata: async () => {},
    claimRun: async () => true,
    audit: async () => {},
    log: () => {},
    ...over,
  };
}

const input = () => ({
  sandboxId: 'sb1',
  externalId: 'sbx_1',
  provider: 'platinum',
  metadata: null,
  reason: 'sweep',
});

function decodeScript(command: string[]): string {
  const b64 = /'([A-Za-z0-9+/=]+)'/.exec(command[2])?.[1] ?? '';
  return Buffer.from(b64, 'base64').toString('utf8');
}

describe('the repair credential', () => {
  test('the script fetches the manifest with the repair token, not the box token', () => {
    const script = renderLegacyBootstrapScript({ relaunch: 'pt-app', repairToken: REPAIR_SECRET });
    expect(script).toContain(`REPAIR_TOKEN='${REPAIR_SECRET}'`);
    // The manifest fetch and every asset download authenticate with the
    // control-plane credential when one was issued.
    expect(script).toContain('Authorization: Bearer $FETCH_TOKEN');
    expect(script).not.toContain('Authorization: Bearer $TOKEN"');
    // The box's own token is still read — it is what the daemon boots with —
    // but it is no longer what the repair depends on.
    expect(script).toContain('readenv KORTIX_SANDBOX_TOKEN');
  });

  test('a box with no usable token of its own can still be repaired', () => {
    // The preflight used to refuse the whole run with "no sandbox token on
    // this box". With a control-plane credential in hand, that is no longer a
    // reason to stop.
    const script = renderLegacyBootstrapScript({ relaunch: 'pt-app', repairToken: REPAIR_SECRET });
    expect(script).not.toContain('fail preflight "no sandbox token on this box"');
    expect(script).toContain('no credential for the manifest fetch');
  });

  test('without a repair token the script still falls back to the box credential', () => {
    const script = renderLegacyBootstrapScript({ relaunch: 'pt-app' });
    expect(script).toContain("REPAIR_TOKEN=''");
    expect(script).toContain('FETCH_TOKEN="$REPAIR_TOKEN"');
  });

  test('the bootstrap mints one, ships it, and releases it afterwards', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const result = await bootstrapLegacyRuntime(input(), deps({}, calls));
    expect(result.outcome).toBe('converged');
    expect(decodeScript(calls.execs[0])).toContain(`REPAIR_TOKEN='${REPAIR_SECRET}'`);
    // A repair credential outliving the repair is a credential nobody revokes.
    expect(calls.released).toBe(1);
  });

  test('the credential is released even when the exec throws', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const result = await bootstrapLegacyRuntime(
      input(),
      deps(
        {
          exec: async () => {
            throw new Error('provider exec refused');
          },
        },
        calls,
      ),
    );
    expect(result.outcome).toBe('failed');
    expect(calls.released).toBe(1);
  });

  test('a mint failure never blocks the repair: it runs on the box credential', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const result = await bootstrapLegacyRuntime(
      input(),
      deps(
        {
          mintRepairToken: async () => {
            throw new Error('token store down');
          },
        },
        calls,
      ),
    );
    expect(result.outcome).toBe('converged');
    expect(decodeScript(calls.execs[0])).toContain("REPAIR_TOKEN=''");
    expect(calls.released).toBe(0);
  });

  test('rotation rejection releases the minted credential without executing', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const failure = new Error('rotation refused');
    await expect(bootstrapLegacyRuntime(input(), deps({
      rotateKortixToken: async () => { throw failure; },
    }, calls))).rejects.toBe(failure);
    expect(calls.execs).toHaveLength(0);
    expect(calls.released).toBe(1);
  });

  test('failed exec reconciliation preserves its error and releases the credential', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const failure = new Error('commit refused');
    const reconciled: Array<boolean | null> = [];
    await expect(bootstrapLegacyRuntime(input(), deps({
      rotateKortixToken: async () => 'kortix_pat_rotated_synthetic',
      exec: async (command) => {
        calls.execs.push(command);
        throw new Error('exec refused');
      },
      commitKortixToken: async (_token, rotated) => {
        reconciled.push(rotated);
        throw failure;
      },
    }, calls))).rejects.toBe(failure);
    expect(reconciled).toEqual([null]);
    expect(calls.execs).toHaveLength(1);
    expect(calls.released).toBe(1);
  });

  test('a null mint falls back without fabricating a release', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const result = await bootstrapLegacyRuntime(input(), deps({ mintRepairToken: async () => null }, calls));
    expect(result.outcome).toBe('converged');
    expect(decodeScript(calls.execs[0])).toContain("REPAIR_TOKEN=''");
    expect(calls.released).toBe(0);
  });

  test('release rejection does not replace success or a rotation error', async () => {
    for (const failsRotation of [false, true]) {
      const calls: Calls = { execs: [], released: 0 };
      const failure = new Error('rotation refused');
      const logs: string[] = [];
      const operation = bootstrapLegacyRuntime(input(), deps({
        mintRepairToken: async () => ({
          secret: REPAIR_SECRET,
          release: async () => { calls.released += 1; throw new Error('revoke refused'); },
        }),
        rotateKortixToken: async () => {
          if (failsRotation) throw failure;
          return null;
        },
        log: (message) => { logs.push(message); },
      }, calls));
      if (failsRotation) await expect(operation).rejects.toBe(failure);
      else expect((await operation).outcome).toBe('converged');
      expect(calls.released).toBe(1);
      expect(logs).toContain('repair credential release failed');
    }
  });


  test('successful exec followed by a rejected commit still releases once', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const failure = new Error('commit refused');
    await expect(bootstrapLegacyRuntime(input(), deps({
      rotateKortixToken: async () => 'kortix_pat_rotated_synthetic',
      commitKortixToken: async () => { throw failure; },
    }, calls))).rejects.toBe(failure);
    expect(calls.execs).toHaveLength(1);
    expect(calls.released).toBe(1);
  });

  test('preparation failure releases once without executing', async () => {
    const calls: Calls = { execs: [], released: 0 };
    const result = await bootstrapLegacyRuntime(input(), deps({
      entrypointSource: () => { throw new Error('preparation refused'); },
    }, calls));
    expect(result.outcome).toBe('failed');
    expect(calls.execs).toHaveLength(0);
    expect(calls.released).toBe(1);
  });

});
