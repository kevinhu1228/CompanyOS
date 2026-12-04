import type { FeatureFlagView } from '@kortix/sdk';
import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import enMessages from '../../../../../../apps/web/translations/en.json';

import {
  DEFAULT_EXPERIMENTAL_COPY,
  ExperimentalTabView,
  filterFeatures,
  localizeFeatureFlag,
  sortFeatures,
} from './experimental-tab';

const betaFeature: FeatureFlagView = {
  key: 'agent_teams',
  name: 'Meta Agent',
  description: 'Coordinate agent sessions.',
  stability: 'beta',
  available: true,
  enabled: true,
  overridden: true,
};

const experimentalFeature: FeatureFlagView = {
  key: 'monitors',
  name: 'Monitors',
  description: 'Run watchers that observe and fire trigger events.',
  stability: 'experimental',
  available: true,
  enabled: false,
  overridden: false,
};

/**
 * `ExperimentalTabView` is the pure, props-only half — no hooks, no data
 * fetching (see this tab's header comment). `features` is passed in already
 * filtered to `available` entries and already carrying any optimistic
 * `enabled` override — that filtering/override logic lives in
 * `ExperimentalTab` (the container) and is untestable here by design, same
 * as every other tab's real container (see `api-keys-tab.test.tsx`).
 */
describe('ExperimentalTabView', () => {
  test('renders injected Serbian state copy and localized feature content', () => {
    const copy = {
      ...DEFAULT_EXPERIMENTAL_COPY,
      stability: { experimental: 'Експериментално', beta: 'Бета', stable: 'Стабилно' },
      overridden: 'Промењено за овај пројекат',
    };
    const out = renderToStaticMarkup(
      <ExperimentalTabView
        features={[
          {
            ...betaFeature,
            name: 'Мета агент',
            description: 'Координишите сесије агената.',
          },
        ]}
        copy={copy}
      />,
    );
    expect(out).toContain('Мета агент');
    expect(out).not.toContain('Бета');
    expect(out).toContain('Промењено за овај пројекат');
    expect(out).not.toContain('Meta Agent');
  });
  test('renders the header title and description', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView />);
    // "Feature flags", not "Experimental": the pane moved to
    // `/workspaces/[id]/admin/feature-flags` and took the name the
    // `CustomizeSection` id has always used.
    expect(out).toContain('Feature flags');
    // The description is the rail row's catalog copy, whatever its wording.
    expect(out).toContain(enMessages.settings.rail.items['feature-flags'].description);
  });

  test('renders one row per feature with its name and description — and no stability badge', () => {
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature, experimentalFeature]} />,
    );
    expect(out).toContain('Meta Agent');
    expect(out).toContain('Coordinate agent sessions.');
    expect(out).toContain('Monitors');
    expect(out).toContain('Run watchers that observe and fire trigger events.');
    // Experimental / Beta / Stable labels were removed (Marko, 2026-09-03).
    expect(out).not.toContain('>Beta<');
    expect(out).not.toContain('>Experimental<');
    expect(out).not.toContain('>Stable<');
  });

  test('one list in name order, every flag treated alike, the warning said once with the on-count', () => {
    const wip = { ...betaFeature, key: 'goals', name: 'Alpha Goals', wip: true, enabled: false } as FeatureFlagView;
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[experimentalFeature, wip, betaFeature]} />,
    );
    expect(out.indexOf('Alpha Goals')).toBeLessThan(out.indexOf('Meta Agent'));
    expect(out.indexOf('Meta Agent')).toBeLessThan(out.indexOf('Monitors'));
    expect(out.split('Not recommended yet').length - 1).toBe(1);
    expect(out).not.toContain('Work in progress');
    expect(out).toContain('1 of 3 on');
  });

  test('a feature switch reflects its enabled state via aria-checked', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} />);
    expect(out).toContain('aria-checked="true"');
  });

  test('a disabled feature switch reflects aria-checked="false"', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[experimentalFeature]} />);
    expect(out).toContain('aria-checked="false"');
  });

  test('every switch carries an accessible name, taken from its own visible row title', () => {
    // The regression this pins: `main`'s `feature-flags-view.tsx` put
    // `aria-label={flag.name}` on the Switch and the port dropped it, leaving
    // every toggle on this tab an unnamed `switch` — a control a screen-reader
    // user hears as "switch, on" with no way to tell which feature it governs.
    // Restored as `aria-labelledby` pointed at the row's printed name, so the
    // spoken label and the visible one cannot drift apart.
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature, experimentalFeature]} />,
    );
    expect(out).toContain('id="feature-flag-agent_teams"');
    expect(out).toContain('id="feature-flag-monitors"');
    expect(out).toMatch(/role="switch"[^>]*aria-labelledby="feature-flag-agent_teams"/);
    expect(out).toMatch(/role="switch"[^>]*aria-labelledby="feature-flag-monitors"/);
    // Every switch in the pane is named — none may ship unlabelled.
    expect(out.match(/role="switch"/g)?.length).toBe(2);
    expect(out.match(/aria-labelledby="feature-flag-/g)?.length).toBe(2);
  });

  test('the id a switch points at is the element holding the feature name', () => {
    // `aria-labelledby` is only a name if the target exists and holds the text.
    // A dangling id would leave the switch just as unnamed as before.
    const out = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} />);
    expect(out).toMatch(/id="feature-flag-agent_teams"[^>]*>Meta Agent</);
  });

  test('a pending feature key disables its own switch', () => {
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature]} pendingKeys={['agent_teams']} canManage />,
    );
    expect(out).toMatch(/role="switch"[^>]*\sdisabled=""/);
  });

  test('an operator_only flag shows "Managed by Kortix" and a disabled, checked switch even for a manager', () => {
    const managed: FeatureFlagView = { ...experimentalFeature, key: 'session_log', name: 'Session log', enabled: true, overridden: true, operator_only: true };
    const out = renderToStaticMarkup(<ExperimentalTabView features={[managed]} canManage />);
    expect(out).toContain('Managed by Kortix');
    expect(out).not.toContain('Overridden for this workspace');
    expect(out).toMatch(/role="switch"[^>]*aria-checked="true"[^>]*\sdisabled=""|role="switch"[^>]*\sdisabled=""[^>]*aria-checked="true"/);
    // An ordinary flag beside it stays writable.
    const mixed = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} canManage />);
    expect(mixed).not.toMatch(/role="switch"[^>]*\sdisabled=""/);
  });

  test('canManage false disables every switch, even with no pending key', () => {
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature]} canManage={false} />,
    );
    expect(out).toMatch(/role="switch"[^>]*\sdisabled=""/);
  });

  test('renders an empty state with no features and no table markup', () => {
    // The shared `EmptyState` primitive since the `main` merge — ported from
    // that branch's `feature-flags-view.tsx`, replacing a bare sentence.
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} />);
    expect(out).toContain('data-slot="empty"');
    expect(out).toContain('No experimental features');
    expect(out).toContain('This deployment exposes no per-workspace feature flags.');
    expect(out).not.toContain('<table');
  });

  test('loading state shows a skeleton, not any feature row', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView isLoading features={[betaFeature]} />);
    expect(out).not.toContain('Meta Agent');
  });

  test('error state shows a retry action, not any feature row', () => {
    const out = renderToStaticMarkup(
      <ExperimentalTabView isError errorMessage="boom" features={[betaFeature]} />,
    );
    expect(out).toContain('Retry');
    expect(out).toContain('boom');
    expect(out).not.toContain('Meta Agent');
  });

  test('only a flag this workspace changed carries an origin line', () => {
    // `overridden` reports WHETHER the project set a choice, not what the
    // default was. A flag that follows the default says nothing: its switch
    // already shows the state.
    const overridden = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} />);
    expect(overridden).toContain('Overridden for this workspace');

    for (const enabled of [false, true]) {
      const inherited = renderToStaticMarkup(
        <ExperimentalTabView features={[{ ...experimentalFeature, enabled }]} />,
      );
      expect(inherited).not.toContain('Default off');
      expect(inherited).not.toContain('Default on');
    }
  });

  test('an overridden row names the platform default and offers a reset; an inherited row does not', () => {
    // A default-on flag switched off: the row says what the default is and
    // gives a way back to it.
    const overridden = renderToStaticMarkup(
      <ExperimentalTabView features={[{ ...betaFeature, enabled: false, default_enabled: true }]} canManage />,
    );
    expect(overridden).toContain('Overridden for this workspace');
    expect(overridden).toContain('Default on');
    expect(overridden).toMatch(/<button[^>]*>Reset to default<\/button>/);
    expect(overridden).not.toMatch(/<button[^>]* disabled=""[^>]*>Reset to default/);

    expect(
      renderToStaticMarkup(
        <ExperimentalTabView features={[{ ...betaFeature, enabled: true, default_enabled: false }]} />,
      ),
    ).toContain('Default off');

    const inherited = renderToStaticMarkup(
      <ExperimentalTabView features={[{ ...experimentalFeature, default_enabled: false }]} canManage />,
    );
    expect(inherited).not.toContain('Reset to default');
  });

  test('an override equal to the default reads as the default and offers no reset', () => {
    // Switching a flag off and on again stores an override that changes nothing.
    for (const [enabled, label] of [
      [true, 'Default on'],
      [false, 'Default off'],
    ] as const) {
      const out = renderToStaticMarkup(
        <ExperimentalTabView features={[{ ...betaFeature, enabled, default_enabled: enabled }]} canManage />,
      );
      expect(out).not.toContain(label);
      expect(out).not.toContain('Overridden for this workspace');
      expect(out).not.toContain('Reset to default');
    }
  });

  test('an override from a server that sends no default keeps its reset', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} canManage />);
    expect(out).toContain('Overridden for this workspace');
    expect(out).toContain('Reset to default');
  });

  test('a description renders its code spans as code, without backticks', () => {
    const out = renderToStaticMarkup(
      <ExperimentalTabView features={[{ ...betaFeature, description: 'Runs goals and `kortix loop`.' }]} />,
    );
    expect(out).toMatch(/<code[^>]*>kortix loop<\/code>\./);
    expect(out).not.toContain('`');
  });

  test('the reset control follows the switch: disabled without the permission or while pending', () => {
    const feature = { ...betaFeature, enabled: false, default_enabled: true };
    for (const out of [
      renderToStaticMarkup(<ExperimentalTabView features={[feature]} canManage={false} />),
      renderToStaticMarkup(
        <ExperimentalTabView features={[feature]} pendingKeys={['agent_teams']} canManage />,
      ),
    ]) {
      expect(out).toMatch(/<button[^>]* disabled=""[^>]*>Reset to default<\/button>/);
    }
    // An operator_only flag reads "Managed by Kortix" and offers no reset to a
    // manager who cannot write it.
    const managed = renderToStaticMarkup(
      <ExperimentalTabView features={[{ ...feature, operator_only: true }]} canManage />,
    );
    expect(managed).not.toContain('Reset to default');
  });

  test('the settings-permission notice renders only when the probe has resolved to a denial', () => {
    // Ported from `main`'s `feature-flags-view.tsx`. While the IAM probe is in
    // flight the switches are already disabled (fail-closed) but the reason is
    // unknown, so the line must stay off rather than assert a denial.
    const denied = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature]} canManage={false} showPermissionNotice />,
    );
    expect(denied).toContain('settings permission');

    const probing = renderToStaticMarkup(
      <ExperimentalTabView features={[betaFeature]} canManage={false} />,
    );
    expect(probing).not.toContain('settings permission');
  });

  test('does not render General-tab markers — the sandbox-provider pin and Delete workspace live there instead', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} />);
    expect(out).not.toContain('Delete workspace');
    expect(out).not.toContain('Sandbox provider');
  });
});

/**
 * Search is CONTROLLED — the container owns the text and hands down an already
 * filtered `features`. These pin what the view does with the two it receives,
 * which is the half a hook-free view can be held to: show the field when there
 * is something to search, and tell the two empty states apart.
 */
describe('ExperimentalTabView — search', () => {
  test('the field appears once there is something to search', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[betaFeature]} />);
    expect(out).toContain('Search features');
  });

  test('no field when the deployment exposes no flags at all', () => {
    // A search box over an empty state is furniture — there is nothing it
    // could ever match.
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} />);
    expect(out).not.toContain('Search features');
  });

  test('the field survives a query that matches nothing', () => {
    // `features` is empty here because the container filtered them all away.
    // Hiding the field now would remove the only control that can undo it.
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} query="zzz" />);
    expect(out).toContain('Search features');
  });

  test('a query matching nothing says so, and does not claim the flags do not exist', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} query="zzz" />);
    expect(out).toContain('No matches for');
    expect(out).toContain('zzz');
    expect(out).not.toContain('No experimental features');
  });

  test('no query and no flags is the deployment-level empty state', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} />);
    expect(out).toContain('No experimental features');
    expect(out).not.toContain('No matches for');
  });

  test('whitespace is not a query — it must not trigger the no-matches message', () => {
    const out = renderToStaticMarkup(<ExperimentalTabView features={[]} query="   " />);
    expect(out).toContain('No experimental features');
    expect(out).not.toContain('No matches for');
  });
});

describe('sortFeatures', () => {
  test('name order only, never by on/off, so a flipped switch keeps its row in place', () => {
    for (const enabled of [false, true]) {
      expect(sortFeatures([{ ...experimentalFeature, enabled }, betaFeature]).map((f) => f.name)).toEqual([
        'Meta Agent',
        'Monitors',
      ]);
    }
  });
});

describe('filterFeatures', () => {
  const all = [betaFeature, experimentalFeature];

  test('a blank query returns the same array, not a copy', () => {
    // Identity matters: a new array on every keystroke would re-render the
    // whole list for a stray space.
    expect(filterFeatures(all, '')).toBe(all);
    expect(filterFeatures(all, '   ')).toBe(all);
  });

  test('matches the display name', () => {
    expect(filterFeatures(all, 'monitors').map((f) => f.key)).toEqual(['monitors']);
  });

  test('matches the raw key — the term docs and support threads actually use', () => {
    expect(filterFeatures(all, 'monitors').map((f) => f.key)).toEqual(['monitors']);
  });

  test('matches the description', () => {
    expect(filterFeatures(all, 'coordinate agent').map((f) => f.key)).toEqual(['agent_teams']);
  });

  test('is case-insensitive and ignores surrounding whitespace', () => {
    expect(filterFeatures(all, '  MONITORS  ').map((f) => f.key)).toEqual(['monitors']);
  });

  test('no match returns empty rather than falling back to everything', () => {
    expect(filterFeatures(all, 'zzz')).toEqual([]);
  });
});

describe('localizeFeatureFlag', () => {
  test('flag copy is read as written, never parsed as ICU: `<command>` is text, not an unclosed tag', () => {
    const description = 'Give an agent `run: <command>` in kortix.yaml.';
    const icu = Object.assign(
      (key: string): string => {
        throw new Error(`INVALID_MESSAGE: UNCLOSED_TAG (${key})`);
      },
      { has: () => true, raw: (key: string) => (key.endsWith('.description') ? description : 'Program agents') },
    );
    expect(localizeFeatureFlag(betaFeature, icu)).toMatchObject({ name: 'Program agents', description });
  });

  const messages: Record<string, string> = {
    'flags.agent_teams.name': 'Мета агент',
    'flags.agent_teams.description': 'Координишите сесије агената.',
  };
  const t = Object.assign((key: string) => messages[key] ?? key, {
    has: (key: string) => key in messages,
    raw: (key: string) => messages[key] ?? key,
  });

  test('a flag the catalogs translate gets the translated name and description', () => {
    const view = localizeFeatureFlag(betaFeature, t);
    expect(view.name).toBe('Мета агент');
    expect(view.description).toBe('Координишите сесије агената.');
  });

  test('a flag the catalogs do not translate keeps the name and description the API sent', () => {
    // During a deploy a page can hold a catalog from the previous API that
    // still lists a flag this web build no longer translates (a graduated
    // flag). The row must read as words, never as a raw message key.
    const graduated: FeatureFlagView = {
      ...experimentalFeature,
      key: 'config_releases',
      name: 'Config Releases',
      description: "Sessions run the base branch's current config.",
    };
    const view = localizeFeatureFlag(graduated, t);
    expect(view.name).toBe('Config Releases');
    expect(view.description).toBe("Sessions run the base branch's current config.");
  });
});
