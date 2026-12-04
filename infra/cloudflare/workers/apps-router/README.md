# Kortix Apps router

This Worker routes one-level App hostnames to the matching Kortix API. It signs
the original host, method, path, and query with that environment's edge secret.
The API verifies the signature before it reads App state or starts a sandbox.

## Edge cache

The Worker caches public static App files in `caches.default` (per Cloudflare
data center). It stores a response only when all of these are true:

- The request is a `GET` with no `Range` or `Upgrade` header.
- The API set `x-kortix-edge-cacheable: public`. The API sets it only on a
  static App with access mode `public`, and strips it from every response an
  App runtime sends, so a server App cannot opt in.
- The response is a `200` whose `Cache-Control` has `public` and `immutable`
  (content-hashed build output; HTML and other files revalidate at the API).
- The response has no `Set-Cookie` and varies on nothing but `Accept-Encoding`.

The cache key is the App URL (host, path, query) plus the negotiated encoding
(`br`, `gzip`, or `identity`). The Worker forwards only that encoding to the
API, so one key holds one body. Another App host never shares a key. In
workerd (Miniflare 4), a `gzip`-only client request reached the Worker as
br-capable and got the decoded body from the `br` entry: the runtime handles
transcoding, and the encoding part of the key is a guard, not a requirement.

The stored copy has `Cache-Control: public, max-age=3600`. A hit restores the
API's browser policy. Responses carry `x-kortix-edge-cache: HIT` or `MISS` for
every cache-eligible request.

The API also sends `Cloudflare-CDN-Cache-Control: no-store` on every App
response. The API hostnames are Cloudflare-proxied, and Cloudflare's default
cache keys on the API host and path, not the App host. That header keeps every
cache before this Worker empty.

Limits:

- There is no purge. A public App switched to private, or a deleted App, keeps
  its cached immutable files reachable by exact URL for up to 1 hour (the edge
  TTL) in each data center that cached them. HTML is never cached, so no page
  links to them. Purge-by-host on access change needs a Cloudflare API token in
  the API; it is not built.
- A deploy needs no purge: a changed file gets a new hashed name.

## Retry while an App is starting

A browser page load asks for many files at once (Documenso: about 200). The
API's App proxy answers part of such a burst with `app_starting` (`202`, or
`503` to a browser sub-resource) even while the App's machine runs. A browser
does not retry a failed module script, so the page stays broken until a reload.
Measured 2026-12-03 on a public prod App: 92 of 206 requests of one fresh page
load failed, and 3 of 80 parallel `curl` requests.

Platinum refuses part of a burst too: its control plane looks up the preview
token in `token_revocations` for every request, with a 2 s timeout, and answers
`503` with `x-pt-edge-verdict: revocation-unavailable` when the lookup is slow.
Its host edge answers `503` with `x-pt-edge-verdict: edge-transport-overloaded`
over 256 active requests per sandbox. Measured 2026-12-04 after the first
retry shipped: 5 of 20 fresh page loads still lost 1 to 7 files this way.

The Worker retries a `GET` whose answer is the API's JSON `app_starting`, or a
`503` with one of those two Platinum verdicts. It
waits 200, 400, 800, 1200, 1600 and 2000 ms, each with jitter of -50 % to
+50 % so the retries of one burst spread out, and signs every attempt again.
After the last retry it returns that answer unchanged. A response that needed
retries carries `x-kortix-edge-retries: <n>`. It never retries a write, a
WebSocket upgrade, an App's own `503`, or the HTML starting page of a
navigation (that page refreshes itself), or any other Platinum verdict.

The cause is the machine layer in the API, two hops in front of the VM
(`.agents/skills/learnings/work/platinum-machines-apps/`). Remove this retry
when that layer moves to the host edge.

Required Cloudflare resources:

- A proxied `*.apps.kortix.com` DNS record.
- A Worker route for `*.apps.kortix.com/*`.
- An Advanced Certificate Manager certificate containing `*.apps.kortix.com`.
- The `DEV_EDGE_SECRET`, `STAGING_EDGE_SECRET`, `PROD_EDGE_SECRET`, and
  `PREVIEW_EDGE_SECRET` Worker secrets.

Run the `Configure Kortix Apps Edge` GitHub workflow after the Worker deploys.
The workflow creates the proxied wildcard DNS record when it is absent. It
refuses to replace a conflicting record. It also verifies the Worker route,
secret bindings, public DNS, TLS, and the signed Dev routing path.

Each API environment must receive the corresponding value as
`KORTIX_APPS_EDGE_SECRET`. The API falls back to its existing `API_KEY_SECRET`
when the dedicated value is absent. Do not store secret values in
`wrangler.toml` or another tracked file.

Deploy:

```sh
npx --yes wrangler@4.34.0 secret put DEV_EDGE_SECRET
npx --yes wrangler@4.34.0 secret put STAGING_EDGE_SECRET
npx --yes wrangler@4.34.0 secret put PROD_EDGE_SECRET
npx --yes wrangler@4.34.0 secret put PREVIEW_EDGE_SECRET
npx --yes wrangler@4.34.0 deploy
```
