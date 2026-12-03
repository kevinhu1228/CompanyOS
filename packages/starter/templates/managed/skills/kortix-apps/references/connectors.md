# Call connectors from an App

Load `kortix-connectors`, especially `<accounts>`, `<approvals>`,
`<from-apps-and-backends>` and `references/sdk.md` → “Calling from an App,
a backend, or a script”. That is the canonical client setup, viewer identity,
service-account provisioning, account scope, error and retry protocol.
Never give App code a raw provider key to bypass connector policy or audit.

## Convex App events

To start an agent from Convex, post an App event from an action. Functions read
the Convex environment, not the machine's. A workspace admin obtains `{token, url}`
from `GET /v1/projects/<project_id>/apps/<app_id>/events/credentials`; store them
with `npx convex env set KORTIX_APP_TOKEN` and `KORTIX_APP_EVENTS_URL` (values
on stdin, never in chat or tracked files). Declare `on: { event: "app.backend.<name>" }`.
Load `kortix-apps` → “Start an agent from an App” for event limits and verification.
