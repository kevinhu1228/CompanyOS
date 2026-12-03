import { describe, expect, test } from 'bun:test';
import type { ProjectTrigger, ProjectTriggerEventType } from '@kortix/sdk';

import { testUiTranslator as t } from '../../../test-utils/intl';
import { autoName, validate } from './trigger-composer-logic';
import { draftFromTrigger, triggerPatch } from './trigger-edit-logic';

function trigger(overrides: Partial<ProjectTrigger> = {}): ProjectTrigger {
  return {
    slug: 'triage',
    path: 'kortix.yaml#triggers.triage',
    name: 'Inbox triage',
    type: 'cron',
    agent: 'default',
    model: null,
    enabled: true,
    cron: '0 0 9 * * *',
    run_at: null,
    timezone: 'UTC',
    secret_env: null,
    prompt_template: 'Triage the inbox',
    session_mode: 'fresh',
    session_id: null,
    session_key: null,
    filter: null,
    session_access: { mode: 'private', memberIds: [], groupIds: [] },
    last_fired_at: null,
    webhook_url: null,
    event: null,
    ...overrides,
  } as ProjectTrigger;
}

const eventType = (over: Partial<ProjectTriggerEventType> = {}): ProjectTriggerEventType => ({
  type: 'GITHUB_COMMIT_EVENT',
  name: 'Commit',
  description: '',
  app: 'github',
  delivery: 'poll',
  config_schema: {
    type: 'object',
    required: ['repo'],
    properties: { repo: { type: 'string' }, limit: { type: 'integer', default: 10 } },
  },
  payload_schema: null,
  ...over,
});

const eventTrigger = (over: Partial<NonNullable<ProjectTrigger['event']>> = {}) =>
  trigger({
    type: 'event',
    cron: null,
    event: {
      connector: 'github-work',
      account: null,
      type: 'GITHUB_COMMIT_EVENT',
      config: { repo: 'acme/api' },
      provider: 'composio',
      app: 'github',
      status: 'active',
      error: null,
      last_event_at: null,
      ...over,
    },
  });

const saved = (t: ProjectTrigger, et: ProjectTriggerEventType | null = null) =>
  draftFromTrigger(t, { eventType: et, model: null });

describe('triggerPatch: only what changed', () => {
  test('an untouched draft patches nothing', () => {
    const base = saved(trigger());
    expect(triggerPatch(base, { ...base })).toEqual({});
    const ev = saved(eventTrigger(), eventType());
    expect(triggerPatch(ev, { ...ev })).toEqual({});
  });

  test('instruction and name travel alone', () => {
    const base = saved(trigger());
    expect(triggerPatch(base, { ...base, instruction: 'Triage and label' })).toEqual({
      prompt_template: 'Triage and label',
    });
    expect(triggerPatch(base, { ...base, nameOverride: '  Renamed ' })).toEqual({ name: 'Renamed' });
  });

  // KRTX-1721: the run limits round-trip as text in the form.
  test('run limits: the saved caps fill the draft, a change sends the number, an emptied field sends null', () => {
    const base = saved(trigger({ max_runs_per_hour: 5, max_runs_per_day: null }));
    expect([base.maxRunsPerHour, base.maxRunsPerDay]).toEqual(['5', '']);
    expect(triggerPatch(base, { ...base, maxRunsPerDay: '40' })).toEqual({ max_runs_per_day: 40 });
    expect(triggerPatch(base, { ...base, maxRunsPerHour: '' })).toEqual({ max_runs_per_hour: null });
    expect(triggerPatch(base, { ...base, maxRunsPerHour: ' 5 ' })).toEqual({});
    // An older server sends no caps: the fields stay empty and patch nothing.
    const older = saved(trigger());
    expect([older.maxRunsPerHour, older.maxRunsPerDay]).toEqual(['', '']);
    expect(triggerPatch(older, { ...older })).toEqual({});
  });

  // KRTX-1721: overlap is default (unset), skip or allow; default sends null.
  test('overlap: the saved value fills the draft, a change sends it, default resets it', () => {
    const unset = saved(trigger());
    expect(unset.overlap).toBe('default');
    expect(triggerPatch(unset, { ...unset })).toEqual({});
    expect(triggerPatch(unset, { ...unset, overlap: 'allow' })).toEqual({ overlap: 'allow' });
    const skip = saved(trigger({ overlap: 'skip' }));
    expect(skip.overlap).toBe('skip');
    expect(triggerPatch(skip, { ...skip, overlap: 'default' })).toEqual({ overlap: null });
  });

  test('two changed fields make one payload with both', () => {
    const base = saved(eventTrigger(), eventType());
    expect(
      triggerPatch(base, { ...base, instruction: 'New words', account: 'acme-bot' }),
    ).toEqual({ prompt_template: 'New words', event_account: 'acme-bot' });
  });

  test('a schedule edit clears the field it replaces', () => {
    const base = saved(trigger());
    expect(triggerPatch(base, { ...base, cron: '0 0 8 * * *' })).toEqual({
      cron: '0 0 8 * * *',
      run_at: null,
      timezone: 'UTC',
    });
    expect(triggerPatch(base, { ...base, runAt: '2030-01-01T09:00:00.000Z' })).toEqual({
      run_at: '2030-01-01T09:00:00.000Z',
      cron: null,
      timezone: 'UTC',
    });
  });

  test('a webhook sends its secret name, and conditions only on non-schedules', () => {
    const base = saved(trigger({ type: 'webhook', cron: null, secret_env: 'OLD_SECRET' }));
    expect(triggerPatch(base, { ...base, secretName: 'NEW_SECRET' })).toEqual({ secret_env: 'NEW_SECRET' });
    expect(
      triggerPatch(base, { ...base, conditions: [{ path: 'body.kind', value: 'push' }] }),
    ).toEqual({ filter: { 'body.kind': 'push' } });
    const cron = saved(trigger());
    expect(triggerPatch(cron, { ...cron, conditions: [{ path: 'a', value: 'b' }] })).toEqual({});
  });

  // KRTX-1721: a filter with operators survives the editor. Opening and saving
  // without a change sends no filter; changing one row sends the whole filter.
  test('conditions with operators round-trip, and only a change is sent', () => {
    const filter = {
      'body.type': 'push',
      'body.ref': { not_prefix: ['refs/heads/kortix/', 'refs/heads/bot/'] },
      'body.sender.login': { not: ['kortix-bot'] },
      'body.action': { in: ['opened', 'reopened'] },
      'body.base': { prefix: ['release/'] },
      'body.pull_request': { exists: true },
      'body.draft': { exists: false },
    };
    const base = saved(trigger({ type: 'webhook', cron: null, secret_env: 'S', filter }));
    expect(base.conditions).toEqual([
      { path: 'body.type', operator: 'equals', value: 'push' },
      { path: 'body.ref', operator: 'not_prefix', value: 'refs/heads/kortix/, refs/heads/bot/' },
      { path: 'body.sender.login', operator: 'not', value: 'kortix-bot' },
      { path: 'body.action', operator: 'in', value: 'opened, reopened' },
      { path: 'body.base', operator: 'prefix', value: 'release/' },
      { path: 'body.pull_request', operator: 'exists', value: '' },
      { path: 'body.draft', operator: 'missing', value: '' },
    ]);
    expect(triggerPatch(base, { ...base })).toEqual({});

    const conditions = base.conditions.map((row) =>
      row.path === 'body.sender.login' ? { ...row, value: 'kortix-bot, other-bot' } : row,
    );
    expect(triggerPatch(base, { ...base, conditions })).toEqual({
      filter: { ...filter, 'body.sender.login': { not: ['kortix-bot', 'other-bot'] } },
    });
  });

  test('run location: a mode carries only the value it needs', () => {
    const base = saved(trigger());
    expect(triggerPatch(base, { ...base, mode: 'reuse' })).toEqual({
      session_mode: 'reuse',
      session_id: null,
      session_key: null,
    });
    expect(triggerPatch(base, { ...base, mode: 'pinned', pinnedSessionId: 's1' })).toEqual({
      session_mode: 'pinned',
      session_id: 's1',
      session_key: null,
    });
    expect(triggerPatch(base, { ...base, mode: 'keyed', sessionKey: ' {{ body.chat }} ' })).toEqual({
      session_mode: 'keyed',
      session_key: '{{ body.chat }}',
      session_id: null,
    });
  });

  test('agent, model and session access', () => {
    const base = saved(trigger());
    const model = { providerID: 'anthropic', modelID: 'm1' };
    const patch = triggerPatch(base, {
      ...base,
      agent: 'build',
      model,
      sessionAccess: { mode: 'project', memberIds: [], groupIds: [] },
    });
    expect(patch.agent).toBe('build');
    expect(patch.model).toBe('anthropic/m1');
    expect(patch.session_access).toEqual({ mode: 'project', memberIds: [], groupIds: [] });
    expect(triggerPatch({ ...base, model }, { ...base, model: null }).model).toBeNull();
  });

  test('the channel it posts to: a move sends space_id, a clear sends null, none sends nothing', () => {
    const inChannel = saved(trigger({ space_id: 'S1' }));
    expect(inChannel.spaceId).toBe('S1');
    expect(saved(trigger()).spaceId).toBeNull();
    expect(triggerPatch(inChannel, { ...inChannel, spaceId: 'S2' })).toEqual({ space_id: 'S2' });
    expect(triggerPatch(inChannel, { ...inChannel, spaceId: null })).toEqual({ space_id: null });
    expect(triggerPatch(inChannel, { ...inChannel, instruction: 'x' })).toEqual({ prompt_template: 'x' });
  });
});

describe('triggerPatch: an app event', () => {
  const base = saved(eventTrigger(), eventType());

  test('event settings send the whole event_config', () => {
    expect(triggerPatch(base, { ...base, configDraft: { repo: 'acme/web', limit: '10' } })).toEqual({
      event_config: { repo: 'acme/web', limit: 10 },
    });
  });

  test('a new event sends its type and a fresh config', () => {
    const next = eventType({ type: 'GITHUB_PULL_REQUEST_EVENT', config_schema: { properties: {} } });
    expect(triggerPatch(base, { ...base, eventType: next, configDraft: {} })).toEqual({
      event: 'GITHUB_PULL_REQUEST_EVENT',
      event_config: {},
    });
  });

  test('another connector sends the connector with its account, so the old account never carries over', () => {
    expect(triggerPatch(base, { ...base, profile: 'github', account: null })).toEqual({
      connector: 'github',
      event_account: null,
    });
    expect(triggerPatch(base, { ...base, profile: 'github', account: 'ci' })).toEqual({
      connector: 'github',
      event_account: 'ci',
    });
  });

  test('an event the catalog lacks keeps its saved config and sends nothing unless edited', () => {
    const stub = saved(eventTrigger());
    expect(stub.eventType?.type).toBe('GITHUB_COMMIT_EVENT');
    expect(triggerPatch(stub, { ...stub, instruction: 'x' })).toEqual({ prompt_template: 'x' });
  });
});

describe('a legacy App or merge trigger', () => {
  const appTrigger = (filter: ProjectTrigger['filter'] = { 'event.name': 'reply.received' }) =>
    trigger({ type: 'app', cron: null, app: 'outreach', filter });
  const mergeTrigger = () =>
    trigger({ type: 'change_request', cron: null, filter: { base: 'main', 'change_request.title': { prefix: ['fix'] } } });

  test('loads as its event; the filter entries that name the event leave the conditions', () => {
    const base = saved(appTrigger({ 'event.name': 'reply.received', 'event.data.lead': { exists: true } }));
    expect(base).toMatchObject({ kind: 'log', logTypes: 'app.outreach.reply.received' });
    expect(base.conditions).toEqual([{ path: 'event.data.lead', operator: 'exists', value: '' }]);
    expect(saved(appTrigger(null)).logTypes).toBe('app.outreach.*');
    const merge = saved(mergeTrigger());
    expect(merge.logTypes).toBe('change_request.merged');
    expect(merge.conditions.map((row) => row.path)).toEqual(['change_request.title']);
  });

  test('a change to the Do fields keeps its type and its event filter', () => {
    const base = saved(appTrigger());
    expect(triggerPatch(base, { ...base })).toEqual({});
    expect(triggerPatch(base, { ...base, instruction: 'x', agent: 'support' })).toEqual({ prompt_template: 'x', agent: 'support' });
    const merge = saved(mergeTrigger());
    const rows = [...merge.conditions, { path: 'change_request.author', operator: 'equals' as const, value: 'bot' }];
    // A new condition keeps the branch: the filter still names the merge it listens to.
    expect(triggerPatch(merge, { ...merge, conditions: rows })).toEqual({
      filter: { 'change_request.title': { prefix: ['fix'] }, 'change_request.author': 'bot', base: 'main' },
    });
  });

  test('a new event writes an Event trigger: type log, the types, and the filter without the old event entries', () => {
    const base = saved(appTrigger({ 'event.name': 'reply.received', 'event.data.lead': 'x' }));
    expect(triggerPatch(base, { ...base, logTypes: 'app.outreach.*' })).toEqual({
      type: 'log',
      events: ['app.outreach.*'],
      filter: { 'event.data.lead': 'x' },
    });
    const merge = saved(mergeTrigger());
    expect(triggerPatch(merge, { ...merge, logSubject: 'cr-*' })).toEqual({
      type: 'log',
      events: ['change_request.merged'],
      event_subject: 'cr-*',
      filter: { 'change_request.title': { prefix: ['fix'] } },
    });
  });
});

describe('every: a fixed period round-trips unchanged', () => {
  const hourly = () => trigger({ cron: null, every_seconds: 3600 });

  test('reads back as the period, not the daily-at-09:00 default', () => {
    const draft = saved(hourly());
    expect(draft.every).toBe('1h');
    expect(autoName(draft, t)).toBe('Every hour');
  });

  test('an untouched period trigger patches nothing', () => {
    const base = saved(hourly());
    expect(triggerPatch(base, { ...base })).toEqual({});
  });

  test('a new period sends only every, clearing cron and run_at', () => {
    const base = saved(hourly());
    expect(triggerPatch(base, { ...base, every: '30m' })).toEqual({ every: '30m', cron: null, run_at: null });
  });

  test('switching to a calendar schedule clears every', () => {
    const base = saved(hourly());
    expect(triggerPatch(base, { ...base, every: null })).toEqual({
      cron: '0 0 9 * * *',
      run_at: null,
      timezone: 'UTC',
      every: null,
    });
  });

  test('a cron trigger never sends every', () => {
    const base = saved(trigger());
    expect(base.every).toBeNull();
    expect(triggerPatch(base, { ...base, cron: '0 0 10 * * *' })).toEqual({
      cron: '0 0 10 * * *',
      run_at: null,
      timezone: 'UTC',
    });
  });

  test('a period under one minute or not a period blocks Save', () => {
    const base = saved(hourly());
    const ctx = { name: 'n', configFields: [], app: null, edit: true };
    expect(validate({ ...base, every: '30s' }, ctx, t).map((p) => p.block)).toEqual(['when']);
    expect(validate({ ...base, every: 'hourly' }, ctx, t).map((p) => p.block)).toEqual(['when']);
    expect(validate(base, ctx, t)).toEqual([]);
  });
});

describe('App target: a trigger that calls an App edits without a prompt', () => {
  const appTarget = () =>
    trigger({
      prompt_template: '',
      target: { app: 'poller', path: '/tick', method: 'POST', payload: { source: 'cron' } },
    });
  const ctx = { name: 'n', configFields: [], app: null, edit: true };

  test('reads back as an App call with its path, method and fixed body', () => {
    const draft = saved(appTarget());
    expect(draft.thenKind).toBe('app');
    expect(draft).toMatchObject({ targetApp: 'poller', targetPath: '/tick', targetMethod: 'POST' });
    expect(validate(draft, ctx, t)).toEqual([]);
  });

  test('a rename saves without inventing a prompt or touching the target', () => {
    const base = saved(appTarget());
    expect(triggerPatch(base, { ...base, nameOverride: 'Poll' })).toEqual({ name: 'Poll' });
  });

  test('a new path sends the whole target and keeps the fixed body', () => {
    const base = saved(appTarget());
    expect(triggerPatch(base, { ...base, targetPath: '/poll', targetMethod: 'GET' })).toEqual({
      target: { app: 'poller', path: '/poll', method: 'GET', payload: { source: 'cron' } },
    });
  });

  test('back to an agent run clears the target and needs an instruction', () => {
    const base = saved(appTarget());
    const agent = { ...base, thenKind: 'agent' as const };
    expect(validate(agent, ctx, t).map((p) => p.block)).toEqual(['then']);
    expect(triggerPatch(base, { ...agent, instruction: 'Do it' })).toEqual({
      prompt_template: 'Do it',
      target: null,
    });
  });

  test('an App call with no App or a bad path blocks Save', () => {
    const base = saved(appTarget());
    expect(validate({ ...base, targetApp: null }, ctx, t).map((p) => p.block)).toEqual(['then']);
    expect(validate({ ...base, targetPath: 'tick' }, ctx, t).map((p) => p.block)).toEqual(['then']);
  });
});
