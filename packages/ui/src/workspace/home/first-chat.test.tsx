import { describe, expect, test } from 'bun:test';
import type { OnboardingUseCase } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';

import { defaultUiMessages } from '../../i18n';
import { SessionIdsProvider } from '../../providers/session-ids';
import { type UiHostComponents, UiProvider } from '../../providers/ui-provider';
import { ModelConnectionBar } from '../../session/models/model-connection-gate';
import { FirstChat } from './first-chat';

const PROJECT = 'p-synthetic';
const ROWS_LABEL = defaultUiMessages.sessionUi.modelGate.offerTitle;
// The ✕ only the dismissible offer carries.
const HIDE_CHATGPT = defaultUiMessages.sessionUi.modelGate.hidePlan.replace('{name}', 'ChatGPT');
// The host's provider dialog slot: with it, the gate may offer Connect.
const COMPONENTS: UiHostComponents = { ProjectProviderModal: () => null };
const CONFIG = { accountApiEnabled: false };

/**
 * First-chat home with `/model-picker` serving one runnable Kortix model and
 * no ChatGPT or Claude plan: the input that makes `SubscriptionOffer` want to
 * show. `composerNoModel` is what the composer decided from its own selection;
 * the composer hands that decision to `ModelConnectionBar`.
 */
function renderFirstChat(
  composerNoModel: boolean,
  profile: { useCase?: OnboardingUseCase; loading?: boolean } = {},
): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  client.setQueryData(qk.project.modelPicker(PROJECT), {
    models: {
      'kortix/synthetic-model': { name: 'Synthetic model', enabled: true },
    },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <UiProvider config={CONFIG} components={COMPONENTS}>
        <SessionIdsProvider projectId={PROJECT}>
          <FirstChat
            projectId={PROJECT}
            composer={<ModelConnectionBar show={composerNoModel} />}
            useCase={profile.useCase}
            profileLoading={profile.loading}
            onPickStarter={() => undefined}
          />
        </SessionIdsProvider>
      </UiProvider>
    </QueryClientProvider>,
  );
}

const rowSets = (html: string) => html.split(`aria-label="${ROWS_LABEL}"`).length - 1;

describe('first-chat connect rows', () => {
  test('one set of rows when the composer has no usable model, though /model-picker lists one', () => {
    const html = renderFirstChat(true);
    expect(rowSets(html)).toBe(1);
    // The composer's no-model rows: the reason line, and no dismiss control.
    expect(html).toContain('data-testid="no-model-reason"');
    expect(html).not.toContain(`aria-label="${HIDE_CHATGPT}"`);
  });

  test('one set of rows, the dismissible offer, when the composer has a model', () => {
    const html = renderFirstChat(false);
    expect(rowSets(html)).toBe(1);
    expect(html).not.toContain('data-testid="no-model-reason"');
    expect(html).toContain(`aria-label="${HIDE_CHATGPT}"`);
  });
});

const FIRST_CHAT = defaultUiMessages.firstChat;
const tasksOf = (useCase: OnboardingUseCase) => Object.values(FIRST_CHAT.starters[useCase]);
/** A row is a list item that holds a button; a loading placeholder holds none. */
const rows = (html: string) => html.split('<li><button type="button"').length - 1;

describe('first-chat first messages', () => {
  test('the kickoff row, then the three tasks of the use case the person chose', () => {
    const html = renderFirstChat(false, { useCase: 'engineering' });
    expect(rows(html)).toBe(4);
    expect(html).toContain(`aria-label="${FIRST_CHAT.startersLabel}"`);
    expect(html).toContain(FIRST_CHAT.setupHint);
    // The hint describes the kickoff row; the row's name is the message alone.
    expect(html).toContain(`aria-label="${FIRST_CHAT.kickoff}" aria-describedby=`);
    expect(html.split('aria-describedby=').length - 1).toBe(1);
    expect(html).not.toContain('aria-busy="true"');
    for (const task of tasksOf('engineering')) expect(html).toContain(task);
    for (const task of tasksOf('other')) expect(html).not.toContain(task);
    // The kickoff comes first: the message a new workspace's composer holds.
    expect(html.indexOf(`>${FIRST_CHAT.kickoff}<`)).toBeLessThan(
      html.indexOf(tasksOf('engineering')[0]!),
    );
  });

  test('with no saved use case, the tasks of "Something else"', () => {
    const html = renderFirstChat(false);
    expect(rows(html)).toBe(4);
    for (const task of tasksOf('other')) expect(html).toContain(task);
  });

  test('while the workspace loads, the kickoff row and three placeholders, never another use case', () => {
    const html = renderFirstChat(false, { loading: true });
    expect(rows(html)).toBe(1);
    expect(html).toContain(FIRST_CHAT.setupHint);
    expect(html.split('animate-pulse').length - 1).toBe(3);
    expect(html).toContain('aria-busy="true"');
    for (const task of tasksOf('other')) expect(html).not.toContain(task);
  });

  test('every use case the workspace setup offers has its three tasks', () => {
    const offered: OnboardingUseCase[] = [
      'founder',
      'engineering',
      'product_design',
      'sales',
      'marketing',
      'support',
      'finance_ops',
      'hr_recruiting',
      'other',
    ];
    expect(Object.keys(FIRST_CHAT.starters).sort()).toEqual([...offered].sort());
    for (const useCase of offered) expect(tasksOf(useCase).filter(Boolean)).toHaveLength(3);
  });
});
