import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { CHATGPT_SECURITY_SETTINGS_URL, ChatGptDeviceChallenge } from './chatgpt-device-challenge';

// ChatGPT refuses the device code until the member turns on device code
// sign-in for Codex; the code step says where, before they enter it.
test('the ChatGPT code step names the device code setting and links to it', () => {
  const html = renderToStaticMarkup(<ChatGptDeviceChallenge url="https://auth.openai.com/codex/device" code="ABCD-1234" />);
  expect(html).toContain('Settings → Security and login');
  expect(html).toContain('Enable device code sign-in for Codex');
  expect(html).toContain(`href="${CHATGPT_SECURITY_SETTINGS_URL}"`);
  expect(html.indexOf('Enable device code sign-in')).toBeLessThan(html.indexOf('ABCD-1234'));
});

test('another provider’s code step does not mention the ChatGPT setting', () => {
  const html = renderToStaticMarkup(
    <ChatGptDeviceChallenge url="https://opencode.ai/device" code="ABCD-1234" description="Enter it on the OpenCode page." />,
  );
  expect(html).not.toContain('device code sign-in');
  expect(html).not.toContain(CHATGPT_SECURITY_SETTINGS_URL);
});
