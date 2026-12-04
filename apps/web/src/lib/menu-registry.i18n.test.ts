import { expect, test } from 'bun:test';
import { createTranslator } from 'next-intl';

import en from '../../translations/en.json';
import fr from '../../translations/fr.json';
import { menuRegistry, translateMenuItem, translateMenuText } from './menu-registry';

test('the Spaces palette destination uses the selected locale without changing its route or gate', () => {
  const item = menuRegistry.find((row) => row.id === 'proj-spaces');
  if (!item) throw new Error('Spaces destination is missing');
  for (const [locale, messages] of [
    ['en', en],
    ['fr', fr],
  ] as const) {
    const translator = createTranslator({
      locale,
      messages,
      namespace: 'hardcodedUi.i18nComplete',
    });
    const translated = translateMenuItem(item, translator);
    expect(translated.label).toBe(messages.sessionSpaces.title);
    expect(translated.href).toBe('/workspaces/{projectId}/spaces');
    expect(translated.requiresFlag).toBe('session_groups');
    expect(translateMenuText('an unknown label', translator)).toBe('an unknown label');
  }
});
