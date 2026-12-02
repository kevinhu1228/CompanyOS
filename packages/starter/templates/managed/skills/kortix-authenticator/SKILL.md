---
name: kortix-authenticator
description: "Your own authenticator app for two-factor sign-in: the Kortix Agent Authenticator connector stores the TOTP/HOTP keys and recovery codes of the sites you sign in to, encrypted in Kortix, and gives you one code at a time. Load when a site asks you to set up two-factor authentication with an authenticator app, shows a QR code or a setup key, shows recovery or backup codes, or asks for a 6-digit code from an authenticator app."
metadata:
  kortix-feature-flag: agent_authenticator
---

<skill name="kortix-authenticator">

<overview>
**Kortix Agent Authenticator** is your own authenticator app. It works on any
site that offers two-factor sign-in with "an authenticator app" (Google
Authenticator, Authy, 1Password: the codes are the same open standard). It
keeps the keys and recovery codes encrypted in Kortix. You see codes only.

Install it once (ready at once, no sign-in):
`kortix connectors catalog install kortix:kortix_agent_authenticator`. The
slug is `kortix-agent-authenticator`; `kortix connectors ls` confirms it.
</overview>

<accounts>
Each account of the connector is one key ring: its own keys and recovery
codes, one key per site login. The tools manage the keys inside one account
(`add_key`, `list_keys`, `remove_key`); the connector manages the accounts.

The install creates one account that the whole workspace shares. A person can
add more on the connector's page (Add account) and share each one like any
connector account: with the workspace, with chosen people or agents, or with
nobody else. With 2 or more accounts, pass `--account "<label>"` on every
call, and use the same account for a site every time: a key lives only in the
account that stored it.
</accounts>

<set-up>
Turn on two-factor on a site:
1. In the site's security settings, choose the authenticator app method.
2. Store the key the site shows, with ONE of these:
   ```sh
   A=kortix-agent-authenticator
   # A QR code: screenshot the page into /workspace/output/, upload it, pass the ref.
   kortix connectors upload /workspace/output/2fa-qr.png --connector $A   # prints {"$kortix_attachment":"<id>"}
   kortix connectors call $A add_key '{"qr_image":{"$kortix_attachment":"<id>"}}'
   # An otpauth:// link (the QR code's content):
   kortix connectors call $A add_key '{"uri":"otpauth://totp/…"}'
   # The "can't scan? enter this key" text:
   kortix connectors call $A add_key '{"secret":"<setup key>","issuer":"GitHub","login":"<login>"}'
   ```
3. Type the returned `caller_only.code` into the site to finish the setup.
   Every code comes back under `caller_only`: an approver never sees it.
4. When the site shows recovery (backup) codes, store them all:
   `kortix connectors call $A save_recovery_codes '{"issuer":"GitHub","recovery_codes":["…","…"]}'`.
</set-up>

<sign-in>
When a site asks for the code:
`kortix connectors call $A get_code '{"issuer":"GitHub"}'`. Type
`caller_only.code` at once. It has at least 8 seconds left, and it is never a
code handed out before: sites refuse a code twice. So a sign-in right after a
setup can wait up to one period (30 seconds) for the next code. A failed code
means: call `get_code` again.

When no code works, or the site asks for a recovery code:
`kortix connectors call $A use_recovery_code '{"issuer":"GitHub"}'`. It hands
out each code once, and warns when 2 or fewer are left: then generate a new
set on the site and store it with `save_recovery_codes`.

A rule can hold `get_code` for a person's approval. Then the code arrives in
your next prompt under `caller_only`, once the person approves.
</sign-in>

<rules>
- Never write a setup key, an `otpauth://` link, a QR image or a recovery code
  into a message, a file you keep, a commit or memory. Give it only to
  `add_key` or `save_recovery_codes`, then delete the screenshot.
- Pass only the arguments `kortix connectors show $A.<tool>` lists; any other
  name is refused.
- Setting up two-factor again on the same login replaces the old key
  (`result: replaced`): the site cancels the old one.
- `list_keys` names the stored sites. Remove a site with
  `remove_key` only after two-factor is off there.
- This does not receive SMS or email codes, push approvals (Duo, Okta
  Verify push) or passkeys. When a site offers a choice, choose the
  authenticator app.
</rules>

</skill>
