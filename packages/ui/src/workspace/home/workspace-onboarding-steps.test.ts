import { expect, test } from 'bun:test';

import {
  firstOnboardingStep,
  normalizeDomain,
  onboardingAppIds,
  pickOnboardingApps,
  profileToSave,
  visibleOnboardingSteps,
} from './workspace-onboarding-steps';

test('a workspace with no saved answer opens on the profile', () => {
  expect(firstOnboardingStep({})).toBe('profile');
});

test('any saved answer resumes the wizard past the profile, on any device', () => {
  expect(firstOnboardingStep({ use_case: 'engineering' })).toBe('model');
  expect(firstOnboardingStep({ company_size: '1-10' })).toBe('model');
  expect(firstOnboardingStep({ company_domain: 'acme.com' })).toBe('model');
});

test('a pasted website is cut down to its domain', () => {
  expect(normalizeDomain('  https://www.Acme.com/about?x=1 ')).toBe('acme.com');
  expect(normalizeDomain('acme.io')).toBe('acme.io');
  expect(normalizeDomain('http://sub.acme.co.uk#top')).toBe('sub.acme.co.uk');
  expect(normalizeDomain('   ')).toBe('');
});

test('only answered fields are sent: an empty string never reaches the API', () => {
  expect(profileToSave({ use_case_note: '  ', company_domain: ' ' })).toEqual({});
  expect(
    profileToSave({
      use_case: 'sales',
      use_case_note: 'ignored without other',
      company_size: '11-50',
      company_domain: 'https://acme.com/',
    }),
  ).toEqual({ use_case: 'sales', company_size: '11-50', company_domain: 'acme.com' });
});

test('the note is sent with "other" only, trimmed', () => {
  expect(profileToSave({ use_case: 'other', use_case_note: '  Research lab ', company_domain: '' })).toEqual({
    use_case: 'other',
    use_case_note: 'Research lab',
  });
});

test('the wizard shows a step only when it has something to do', () => {
  const base = { current: 'profile' as const, modelReady: false, chat: null, invite: false };
  expect(visibleOnboardingSteps(base)).toEqual(['profile', 'model', 'apps']);
  // A runnable model hides the model step; a chat picked on /signup adds its step.
  expect(visibleOnboardingSteps({ ...base, modelReady: true, chat: 'slack' })).toEqual(['profile', 'chat', 'apps']);
  // The step on screen always stays in the list, so the progress never loses it.
  expect(visibleOnboardingSteps({ ...base, current: 'model', modelReady: true })).toEqual(['profile', 'model', 'apps']);
  // A person who may invite members gets the invite step last.
  expect(visibleOnboardingSteps({ ...base, invite: true })).toEqual(['profile', 'model', 'apps', 'invite']);
});

test('each use case names its own first apps, and "Something else" names none', () => {
  expect(onboardingAppIds('engineering').slice(0, 2)).toEqual(['kortix:github', 'kortix:linear']);
  expect(onboardingAppIds('sales')[0]).toBe('kortix:hubspot');
  expect(onboardingAppIds('finance_ops')[0]).toBe('kortix:stripe');
  expect(onboardingAppIds('other')).toEqual([]);
  expect(onboardingAppIds(undefined)).toEqual([]);
  for (const useCase of ['founder', 'engineering', 'product_design', 'sales', 'marketing', 'support', 'finance_ops', 'hr_recruiting'] as const) {
    const ids = onboardingAppIds(useCase);
    expect(ids.length).toBe(6);
    expect(new Set(ids).size).toBe(6);
  }
});

test("the step lists the use case's apps first, then fills from the popular ones, each app once", () => {
  const app = (id: string) => ({ id });
  const popular = ['gmail', 'calendar', 'notion', 'linear', 'drive', 'atlassian', 'figma'].map(app);
  expect(pickOnboardingApps([app('github'), app('linear')], popular, 6).map((entry) => entry.id)).toEqual([
    'github', 'linear', 'gmail', 'calendar', 'notion', 'drive',
  ]);
  expect(pickOnboardingApps([], popular, 6).map((entry) => entry.id)).toEqual(['gmail', 'calendar', 'notion', 'linear', 'drive', 'atlassian']);
});
