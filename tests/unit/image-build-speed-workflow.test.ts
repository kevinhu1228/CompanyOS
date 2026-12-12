import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, readRepoFile, readWorkflow as read } from '../src/fixtures/repo';

// Guards the container-image build topology. Before 2026-08-19 every image in
// build-staging.yml built both arches on ONE x86 runner under QEMU, with no
// BuildKit cache: measured on run 32293230397 the arm64 leg was 2791.6s of
// 3469.0s total buildx node time (80.5%) and the API job alone ran 22-26 min,
// 97-98% of the workflow's wallclock. These assertions exist so that cost
// cannot come back by accident.

const IMAGES = ['api', 'gateway', 'frontend'] as const;
const DOCKERFILE: Record<(typeof IMAGES)[number], string> = {
  api: 'apps/api/Dockerfile',
  gateway: 'apps/llm-gateway/Dockerfile',
  frontend: 'apps/web/Dockerfile',
};

// Linux jobs default to free GitHub-hosted runners (this repo is public).
// Unless pinned for a documented reason, a repo-variable switch selects the
// pool: `${{ vars.CI_RUNNER_<tier> || '<label>' }}`.
// Setting the variable (e.g. to `blacksmith-8vcpu-ubuntu-2404`) moves that tier
// to another runner pool with no code change — the only lever that still works
// when the default pool is what is broken, since a PR needs runners to merge.
// Blacksmith was the default from 2026-08-26 to 2026-10-08 and billed ~$2.7k in
// September for minutes GitHub gives this repo for free.
const RUNNER_L = "${{ vars.CI_RUNNER_L || 'ubuntu-24.04' }}";
const RUNNER_L_ARM = "${{ vars.CI_RUNNER_L_ARM || 'ubuntu-24.04-arm' }}";
const BUILDX = 'uses: docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069 # v4.4.1';
const BUILD_PUSH = 'uses: docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc # v7.4.0';

// The block of a workflow belonging to one top-level job id.
const jobBlock = (workflow: string, jobId: string): string => {
  const start = workflow.indexOf(`\n  ${jobId}:\n`);
  expect(start, `job ${jobId} is missing`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next);
};

describe('staging image builds are native per-arch, cached, and merged', () => {
  const source = read('build-staging.yml');

  it('never reintroduces QEMU emulation', () => {
    // A single runner emulating the other arch is the 4.4-9.4x-per-step cost
    // this topology exists to remove.
    // Match the step, not the prose: the header comment names it as history.
    expect(source).not.toContain('uses: docker/setup-qemu-action');
  });

  it.each(IMAGES)('builds %s natively on one runner per arch', (image) => {
    const job = jobBlock(source, `build-${image}`);

    expect(job).toContain('runs-on: ${{ matrix.runner }}');
    // Each leg's runner architecture must match the platform it produces, and
    // both legs keep the kill-switch fallback (see RUNNER_* above).
    expect(job).toContain(`platform: linux/amd64\n            runner: ${RUNNER_L}`);
    expect(job).toContain(`platform: linux/arm64\n            runner: ${RUNNER_L_ARM}`);
    // Emulating both arches in one job is exactly what this replaced.
    expect(job).not.toContain('platforms: linux/amd64,linux/arm64');
  });

  it.each(IMAGES)('gives %s a registry layer cache keyed per image and arch', (image) => {
    const job = jobBlock(source, `build-${image}`);

    // The registry cache is what makes an unchanged-dependency build warm:
    // measured 2026-08-25, it reused 34-45 layers where Blacksmith's sticky
    // disk reused 0. Keyed per arch so an arm64 leg never reads amd64 layers.
    // mode=max caches intermediate stages too.
    expect(job).toContain(BUILDX);
    expect(job).toContain(BUILD_PUSH);
    expect(job).toContain(
      `cache-from: type=registry,ref=kortix/kortix-${image}:staging-buildcache-\${{ matrix.arch }}`,
    );
    expect(job).toContain(
      `cache-to: type=registry,ref=kortix/kortix-${image}:staging-buildcache-\${{ matrix.arch }},mode=max`,
    );
  });

  it.each(IMAGES)('publishes %s by digest, never by tag, from the arch legs', (image) => {
    const job = jobBlock(source, `build-${image}`);

    // Tagging from a single-arch leg would clobber the multi-arch manifest.
    expect(job).toContain('push-by-digest=true');
    expect(job).not.toContain('tags:');
  });

  it.each(IMAGES)('keeps the exact three %s staging tags on the merge job', (image) => {
    const merge = jobBlock(source, `merge-${image}`);

    // Tag semantics are load-bearing: deploy-prod retags staging-<sha8>.
    expect(merge).toContain(
      `--tag "kortix/kortix-${image}:staging-\${{ needs.version.outputs.sha }}"`,
    );
    expect(merge).toContain(`--tag "kortix/kortix-${image}:staging-latest"`);
    expect(merge).toContain(
      `--tag "kortix/kortix-${image}:staging-\${{ needs.version.outputs.sha8 }}"`,
    );
    // A partial merge must fail rather than ship a single-arch manifest.
    expect(merge).toContain('-ne 2');
  });

  it('gates the staging deploy dispatch on the merged manifests', () => {
    const dispatch = jobBlock(source, 'dispatch-deploy');

    // Dispatching on the per-arch legs would race the manifest publish.
    expect(dispatch).toContain(
      'needs: [version, merge-api, merge-gateway, merge-frontend]',
    );
  });
});

describe('dev image builds stay single-arch and cached', () => {
  const source = read('deploy-dev.yml');

  it('carries no QEMU setup, since every dev build is linux/amd64', () => {
    // Dev images are consumed only by ECS Fargate, which runs x86_64.
    expect(source).not.toContain('uses: docker/setup-qemu-action');
    expect(source).not.toContain('platforms: linux/amd64,linux/arm64');
  });

  it.each(IMAGES)('keeps the %s dev build on the registry layer cache', (image) => {
    const job = jobBlock(source, `build-${image}`);

    expect(job).toContain(BUILDX);
    expect(job).toContain(`file: ${DOCKERFILE[image]}`);
    expect(job).toContain(BUILD_PUSH);
    expect(job).toContain(`cache-from: type=registry,ref=kortix/kortix-${image}:dev-buildcache`);
    expect(job).toContain(
      `cache-to: type=registry,ref=kortix/kortix-${image}:dev-buildcache,mode=max`,
    );
  });
});

describe('every Linux job defaults to a free runner behind the runner switch', () => {
  // A bare label has no rollback lever, and a paid default label bills every
  // run. The wizard PR (#6901) shipped bare `blacksmith-4vcpu-*` labels; this
  // pins the switch AND a GitHub-hosted default (free on a public repo).
  const workflows = readdirSync(resolve(REPO_ROOT, '.github/workflows')).filter(
    (name) => name.endsWith('.yml'),
  );
  const tiered =
    /^\$\{\{ vars\.CI_RUNNER_(S|M|L|L_ARM|M_2204) \|\| 'ubuntu-2(2|4)\.04(-arm)?' \}\}$/;
  const githubHostedRunnerJobs = new Set([
    'deploy-prod.yml:publish-llm-catalog',
    'deploy-prod.yml:publish-sdk',
    'deploy-prod.yml:publish-ui',
    'deploy-prod.yml:publish-agent-tunnel',
    // They pull hundreds of MB of build artifacts from GitHub's storage. A
    // sandbox runner pulled them at ~0.4 MB/s: v0.18.2's desktop installers
    // and four dev-latest publishes in a row hit their timeout.
    'deploy-prod.yml:attach-desktop',
    'deploy-prod.yml:attach-capture',
    'deploy-dev.yml:publish-dev-release',
  ]);
  // Capture needs systemd. The authorization jobs execute PR-head code, so
  // keep both off runner pools that repository variables can redirect.
  const pinnedHostedVmJobs = new Map([
    ['capture-build.yml:linux-deb', 'ubuntu-22.04'],
    ['tests.yml:authorization-fixture', 'ubuntu-24.04'],
    ['tests.yml:authorization-report', 'ubuntu-24.04'],
  ]);

  it.each(workflows)('%s', (name) => {
    const source = read(name);
    // Blacksmith's Docker actions need a Blacksmith runner to do anything.
    expect(source).not.toContain('uses: useblacksmith/');
    const seenGithubHostedRunnerJobs = new Set<string>();
    for (const match of source.matchAll(/^ {4}runs-on: (.+)$/gm)) {
      const value = match[1];
      const job = Array.from(source.slice(0, match.index).matchAll(/^ {2}([a-z0-9-]+):$/gm)).at(
        -1,
      )?.[1];
      const key = `${name}:${job}`;
      if (githubHostedRunnerJobs.has(key)) {
        expect(value, `runs-on in ${key}`).toBe('ubuntu-latest');
        seenGithubHostedRunnerJobs.add(key);
        continue;
      }
      if (pinnedHostedVmJobs.has(key)) {
        expect(value, `runs-on in ${key}`).toBe(pinnedHostedVmJobs.get(key));
        seenGithubHostedRunnerJobs.add(key);
        continue;
      }
      if (value === '${{ matrix.runner }}') continue;
      expect(value, `runs-on in ${name}`).toMatch(tiered);
    }
    const expectedHere = new Set(
      [...githubHostedRunnerJobs, ...pinnedHostedVmJobs.keys()].filter((key) => key.startsWith(`${name}:`)),
    );
    expect(seenGithubHostedRunnerJobs).toEqual(expectedHere);
    for (const [, value] of source.matchAll(/^ {12}runner: (.+)$/gm)) {
      // macOS and Windows are GitHub-hosted labels with no tier variable.
      if (/^(macos|windows)-/.test(value)) continue;
      expect(value, `matrix runner in ${name}`).toMatch(tiered);
    }
  });
});

describe('the API Dockerfile keeps its install layer off the source path', () => {
  const dockerfile = readRepoFile('apps/api/Dockerfile');

  it('copies manifests before pnpm install and sources after it', () => {
    const manifest = dockerfile.indexOf('COPY ${SERVICE}/package.json');
    const install = dockerfile.indexOf('pnpm install --filter ./${SERVICE}...');
    const sources = dockerfile.indexOf('COPY ${SERVICE} ./${SERVICE}');

    expect(manifest).toBeGreaterThan(-1);
    expect(sources).toBeGreaterThan(-1);
    // Source before install is what made every code edit reinstall every dep.
    expect(manifest).toBeLessThan(install);
    expect(install).toBeLessThan(sources);
  });

  it('keeps the manifest and source copy lists identical', () => {
    // A package whose manifest is copied but whose source is not installs
    // fine and then fails at runtime.
    // Scope to the deps stage: the sandbox-cli stage copies packages too.
    const deps = dockerfile.slice(
      dockerfile.indexOf('FROM ${DOCKER_HUB}/library/node:22-slim AS deps'),
      dockerfile.indexOf('# ---- Runner Stage ----'),
    );
    const pkgs = (re: RegExp) => [...deps.matchAll(re)].map((m) => m[1]).sort();
    const manifests = pkgs(/^COPY (packages\/[a-z-]+)\/package\.json /gm);
    const sources = pkgs(/^COPY (packages\/[a-z-]+) \.\/packages\//gm);

    expect(manifests.length).toBeGreaterThan(0);
    expect(manifests).toEqual(sources);
  });

  it('builds the cross-compiled stages on the build platform, never emulated', () => {
    // These stages hardcode amd64 output (GOARCH=amd64 / bun-linux-x64), so
    // emulating them under a foreign target platform is pure waste.
    for (const stage of ['app-runtime', 'sandbox-agent', 'sandbox-cli']) {
      const line = dockerfile
        .split('\n')
        .find((l) => l.startsWith('FROM') && l.endsWith(`AS ${stage}`));
      expect(line, `stage ${stage}`).toContain('--platform=$BUILDPLATFORM');
    }
  });
});

describe('CI image builds pull base images through the Docker Hub cache', () => {
  // On 2026-12-10/11 the shared CI Docker Hub account ran out of pulls: ~12 of
  // 40 dev deploys failed or needed reruns on `429 Too Many Requests` for
  // library/node and oven/bun. CI now pulls them through the ECR pull-through
  // cache (infra/terraform/security-baseline/ecr-docker-hub-cache.tf). A base
  // image named without ${DOCKER_HUB}, or a build job that does not pass it,
  // goes back to Docker Hub with no error until the limit runs out again.
  const CACHE_STEP = 'uses: ./.aws-env/.github/actions/docker-hub-cache';
  const BUILDKIT_IMAGE = 'driver-opts: image=${{ env.DOCKER_HUB }}/moby/buildkit:buildx-stable-1';

  it.each(IMAGES)('names every %s base image through DOCKER_HUB, default Docker Hub', (image) => {
    const dockerfile = readRepoFile(DOCKERFILE[image]);
    const lines = dockerfile.split('\n');
    const firstFrom = lines.findIndex((l) => l.startsWith('FROM '));
    // A global ARG: declared before the first FROM, so every FROM can read it.
    // The default keeps local and self-host builds on Docker Hub unchanged.
    expect(lines.slice(0, firstFrom)).toContain('ARG DOCKER_HUB=docker.io');
    // A `# syntax=` frontend is one more Docker Hub pull, outside the cache.
    expect(dockerfile).not.toMatch(/^# *syntax=/m);

    const stages: string[] = [];
    for (const line of lines.filter((l) => l.startsWith('FROM '))) {
      const [, base, stage] = /^FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?$/.exec(line) ?? [];
      expect(base, line).toBeDefined();
      if (!stages.includes(base)) expect(base, line).toMatch(/^\$\{DOCKER_HUB\}\/[a-z0-9-]+\/[a-z0-9.-]+:/);
      if (stage) stages.push(stage);
    }
  });

  it.each([
    ['deploy-dev.yml', 'build-api'],
    ['deploy-dev.yml', 'build-gateway'],
    ['deploy-dev.yml', 'build-frontend'],
    ['build-staging.yml', 'build-api'],
    ['build-staging.yml', 'build-gateway'],
    ['build-staging.yml', 'build-frontend'],
  ])('%s %s logs in to the cache before BuildKit starts and passes DOCKER_HUB', (file, jobId) => {
    const job = jobBlock(read(file), jobId);
    const cache = job.indexOf(CACHE_STEP);
    const buildx = job.indexOf(BUILDX);
    const build = job.indexOf(BUILD_PUSH);

    expect(cache, 'cache step').toBeGreaterThan(-1);
    // BuildKit's own image comes from the same cache, so the login goes first.
    expect(cache).toBeLessThan(buildx);
    expect(buildx).toBeLessThan(build);
    expect(job.slice(buildx, build)).toContain(BUILDKIT_IMAGE);
    expect(job.slice(build)).toMatch(/build-args: \|\n +DOCKER_HUB=\$\{\{ env\.DOCKER_HUB \}\}\n/);
  });
});
