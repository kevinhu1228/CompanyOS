import { describe, expect, test } from 'bun:test';

import {
  claimOf,
  eventProducer,
  eventsFilter,
  readEventsSearch,
  writeEventsSearch,
} from './events-logic';
import { legacyEventsRedirect, workspaceEventHref } from './events-href';

const params = (qs: string) => new URLSearchParams(qs);

describe('the Events view URL', () => {
  test('reads the state, the types, the subject and the open event; anything unknown is the default', () => {
    expect(readEventsSearch(params('view=events&state=failed&types=lead.*&subject=lead-1&event=e1'))).toEqual({
      state: 'failed',
      type: 'lead.*',
      subject: 'lead-1',
      event: 'e1',
    });
    expect(readEventsSearch(params('state=bogus&type=cron'))).toEqual({ state: 'all', type: '', subject: '', event: null });
    expect(readEventsSearch(null).state).toBe('all');
  });

  test('a change keeps every other key, drops empty values and the default state, and writes types (never the kind filter `type`)', () => {
    const qs = writeEventsSearch('view=events&type=cron&state=failed', { state: 'all', type: 'lead.*', event: 'e2' });
    expect(params(qs).get('view')).toBe('events');
    expect(params(qs).get('type')).toBe('cron');
    expect(params(qs).get('types')).toBe('lead.*');
    expect(params(qs).get('event')).toBe('e2');
    expect(params(qs).has('state')).toBe(false);
    expect(params(writeEventsSearch(qs, { event: null, type: '' })).has('event')).toBe(false);
  });

  test('an event link opens the Events page at that event', () => {
    expect(workspaceEventHref('ws-1', 'e1')).toBe('/workspaces/ws-1/admin/events?event=e1');
    expect(workspaceEventHref('ws-1')).toBe('/workspaces/ws-1/admin/events');
  });

  test('an old Triggers link with ?view=events lands on the Events page with its filters', () => {
    expect(legacyEventsRedirect('ws-1', 'view=events&event=e1&types=lead.*&id=x')).toBe(
      '/workspaces/ws-1/admin/events?event=e1&types=lead.*',
    );
    expect(legacyEventsRedirect('ws-1', 'type=cron')).toBeNull();
  });
});

describe('the list filter', () => {
  test('sends valid globs and the subject; a half-typed or invalid glob is left out, not sent', () => {
    expect(eventsFilter({ type: 'lead.*, order.placed', subject: ' lead-1 ' })).toEqual({
      types: ['lead.*', 'order.placed'],
      subject: 'lead-1',
    });
    expect(eventsFilter({ type: 'lead created, ', subject: '' })).toEqual({});
  });

  test('a state tab other than All is the server filter `handled`; All sends none', () => {
    expect(eventsFilter({ type: '', subject: '', state: 'failed' })).toEqual({ handled: 'failed' });
    expect(eventsFilter({ type: 'lead.*', subject: '', state: 'all' })).toEqual({ types: ['lead.*'] });
  });
});

describe('who produced an event', () => {
  test('reads the source: the viewer, another person, a session, an App, Kortix, a channel', () => {
    const of = (source: string) => eventProducer({ source, actor: null }, 'u1');
    expect(of('person:u1')).toEqual({ kind: 'you', label: '' });
    expect(of('person:u2')).toEqual({ kind: 'person', label: '' });
    expect(of('session:0123456789abcdef')).toEqual({ kind: 'session', label: '01234567' });
    expect(of('app:crm')).toEqual({ kind: 'app', label: 'crm' });
    expect(of('kortix')).toEqual({ kind: 'kortix', label: 'Kortix' });
    expect(of('slack:T123')).toEqual({ kind: 'channel', label: 'slack' });
    expect(of('something')).toEqual({ kind: 'other', label: 'something' });
  });
});

describe('the claim on a subject', () => {
  const ev = (type: string, source = 'person:u1') => ({ type, source, actor: null, time: '2026-12-02T10:00:00Z' });

  test('the newest claim or release decides; no claim event means free', () => {
    expect(claimOf([])).toEqual({ claimed: false });
    expect(claimOf([ev('work.claimed')])).toMatchObject({ claimed: true, source: 'person:u1' });
    expect(claimOf([ev('work.released'), ev('work.claimed')])).toEqual({ claimed: false });
    expect(claimOf([ev('lead.created'), ev('work.claimed', 'session:s1')])).toMatchObject({ claimed: true, source: 'session:s1' });
  });
});
