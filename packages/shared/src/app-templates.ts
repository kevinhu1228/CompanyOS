/**
 * App templates: data, never platform code. A template is the `kortix.yaml`
 * `apps` blocks of a ready-made App, the files its Apps build from, and what
 * to do after the first deploy. `kortix apps launch --template <name>` writes
 * the blocks and files and deploys them; the kortix-apps skill documents each.
 *
 * Every image is pinned by digest: a template never changes under an App.
 */

interface AppTemplate {
  name: string;
  /** One line for `kortix apps launch --help`. */
  summary: string;
  /** The App slug `launch` uses without `--name`: what the App is, not what runs it. */
  defaultName: string;
  /** `apps.<slug>` blocks; `name` is the slug the user chose. */
  blocks: (name: string) => Record<string, Record<string, unknown>>;
  /** Files the blocks build from, by path from the project root. A file that exists is kept. */
  files?: (name: string) => Record<string, string>;
  /** The order to deploy the blocks in (Apps that others use first). */
  deployOrder: (name: string) => string[];
  /** Project secrets the launch writes, each right after its App deploys. */
  secrets?: (name: string) => AppTemplateSecret[];
  /** Printed after the deploy: the commands that finish the setup. */
  nextSteps: (name: string) => string[];
}

/** A project secret whose value is the last line `command` prints on a machine of the App `app`. */
export interface AppTemplateSecret {
  name: string;
  app: string;
  command: string[];
}

/** `crm-data` → `CRM_DATA`: a slug as an env name. */
function slugEnvName(slug: string): string {
  return slug.toUpperCase().replace(/-/g, '_');
}

/** The self-hosted Convex backend, git 5c7cb5b (2026-09-28). `/version` answers `unknown`: the digest is the version. */
const CONVEX_BACKEND = 'ghcr.io/convex/convex-backend@sha256:d715e9ec088784407ca4ba2d3db592702cd328d02c76cdca3852c0018f2a76b4';
/** Convex's dashboard image, the same release line. */
const CONVEX_DASHBOARD = 'ghcr.io/convex/convex-dashboard@sha256:f85cf0d0448b9c835ae3df5c7c1c6f0145dd4c8f0f92eb0245daf304efdd9f1a';
/** The `convex` npm CLI that matches CONVEX_BACKEND. Bump both together. */
const CONVEX_CLI_VERSION = '1.46.0';

/**
 * `apps/<name>/dashboard/start.js`: runs Convex's dashboard and signs it in.
 * String.raw keeps every backslash as written; the file uses no backticks and
 * no `${`, so it embeds verbatim.
 */
const CONVEX_DASHBOARD_START = String.raw`// Runs the Convex dashboard for one backend and signs it in.
//
// Convex's dashboard runs on port 6792. This server, on the App's port 6791,
// serves "/" as a page that frames the dashboard and answers its
// "dashboard-credentials-request" (Convex's embedding protocol) with the admin
// key, so the Kortix Apps page opens it signed in. Every other path goes to
// the dashboard. Only project admins reach this App (access: admins), so the
// page may carry the key. The key is the project secret <NAME>_ADMIN_KEY.
const { spawn } = require('child_process');
const http = require('http');

const backend = process.env.BACKEND;
// The backend through this App's own binding: same origin, behind the same gate.
const deploymentUrl = process.env.KORTIX_APP_URL + '/_kortix/apps/' + backend;
const adminKey = process.env.NEXT_PUBLIC_ADMIN_KEY || '';

const dashboard = spawn('node', ['server.js'], {
  cwd: '/app/dashboard-self-hosted',
  stdio: 'inherit',
  env: { ...process.env, PORT: '6792', HOSTNAME: '127.0.0.1', NEXT_PUBLIC_DEPLOYMENT_URL: deploymentUrl },
});
// One process exits, the machine exits, and Kortix restarts both.
dashboard.on('exit', (code) => process.exit(code ?? 1));

const credentials = JSON.stringify({ type: 'dashboard-credentials', adminKey, deploymentUrl, deploymentName: backend })
  .replace(/</g, '\\u003c');
const page = '<!doctype html><meta charset="utf-8"><title>Convex dashboard</title>'
  + '<style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style>'
  + '<iframe src="/?embedded=1"></iframe>'
  + '<script>const c=' + credentials + ';addEventListener("message",(e)=>{'
  + 'if(e.origin===location.origin&&e.data&&e.data.type==="dashboard-credentials-request")'
  + 'e.source.postMessage(c,location.origin)})</script>';

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(page);
    return;
  }
  const upstream = http.request(
    { host: '127.0.0.1', port: 6792, path: req.url, method: req.method, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    },
  );
  upstream.on('error', () => {
    res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}).listen(6791, '0.0.0.0');
`;

const convexDashboardDockerfile = (name: string) => `# The Convex dashboard for the ${name} backend, opened signed in from the Kortix Apps page.
FROM ${CONVEX_DASHBOARD}
ENV BACKEND=${name}
COPY start.js /kortix/start.js
`;

/** Node 22 for watcher Apps (2026-10-22). */
const WATCHER_NODE = 'node:22.23.4-alpine3.24@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914';

/**
 * `apps/<name>/runner.js`: the watcher's server. Kortix calls POST /tick on a
 * schedule; the runner asks `check()` (watch.js) what is true now and posts it
 * as App events. String.raw keeps it verbatim: no backticks, no `${`.
 */
const WATCHER_RUNNER = String.raw`// Kortix watcher runner: edit watch.js, not this file.
//
// Kortix calls POST /tick on a schedule (an "every" trigger that targets this
// App). Each tick runs check() from watch.js. check() returns what is true NOW
// as App events. The runner gives each event an id built from its name and
// data, and posts them all to Kortix. Kortix fires each id once (30 days), so
// an unchanged state starts nothing and a change starts the work. Every post,
// a deduplicated one too, tells Kortix the watcher is alive
// (expect_event_within); with nothing to report the runner sends a heartbeat.
const http = require('node:http');
const crypto = require('node:crypto');
const watch = require('./watch.js');

const PORT = Number(process.env.PORT || 3000);
const BATCH = 50;
const ATTEMPTS = 4;
const HEARTBEAT = { name: 'kortix.heartbeat' };

function contentId(event) {
  const text = event.name + '\n' + JSON.stringify(event.data === undefined ? {} : event.data);
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function post(events) {
  let last = '';
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const response = await fetch(process.env.KORTIX_APP_EVENTS_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + process.env.KORTIX_APP_TOKEN, 'content-type': 'application/json' },
      body: JSON.stringify({ events: events }),
    });
    if (response.ok) return response.json();
    last = response.status + ' ' + (await response.text()).slice(0, 300);
    if (response.status !== 429 && response.status < 500) break;
    const wait = Number(response.headers.get('retry-after')) || attempt * 2;
    await sleep(Math.min(wait, 30) * 1000);
  }
  throw new Error('Kortix refused the events: ' + last);
}

async function tick() {
  const found = await watch.check();
  const events = (Array.isArray(found) ? found : []).map(function (event) {
    if (!event || typeof event.name !== 'string') throw new Error('check() must return [{ name, data }]');
    return { name: event.name, data: event.data === undefined ? {} : event.data, id: event.id || contentId(event) };
  });
  const batches = events.length > 0 ? events : [HEARTBEAT];
  const totals = { events: events.length, triggers: 0, accepted: 0, deduped: 0, suppressed: 0, unmatched: 0 };
  for (let i = 0; i < batches.length; i += BATCH) {
    const answer = await post(batches.slice(i, i + BATCH));
    for (const key of ['accepted', 'deduped', 'suppressed', 'unmatched']) totals[key] += answer[key] || 0;
    totals.triggers = answer.triggers || 0;
    if (answer.hint) totals.hint = answer.hint;
  }
  return totals;
}

http.createServer(async function (request, response) {
  function send(status, body) {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  }
  const path = (request.url || '/').split('?')[0];
  if (path === '/health') return send(200, { ok: true });
  if (path === '/tick' && request.method === 'POST') {
    try {
      return send(200, await tick());
    } catch (error) {
      console.error('[watcher] tick failed:', error);
      return send(502, { error: String((error && error.message) || error) });
    }
  }
  return send(404, { error: 'not found' });
}).listen(PORT, function () { console.log('[watcher] listening on ' + PORT); });
`;

/** `apps/<name>/watch.js`: the one function an agent edits. A working example. */
const WATCHER_CHECK = String.raw`// What this watcher checks. Edit check(): return what is true NOW, as App
// events { name, data }. Kortix builds each id from the name and data and
// fires an id once (30 days): an unchanged state starts nothing, a change
// starts the trigger that listens for the name.
//
// - Put only what the next step needs in data. Never the time of your check
//   or a counter: they change on every check and would start work every time.
// - A return to an earlier state (back to normal after an incident) is the
//   same content, and Kortix fires an id once in 30 days. When the return
//   matters, add what makes it new: the source's own change stamp or version
//   (page.updated_at below), or the id of the incident that just ended.
// - Many things: one event per thing, e.g. { name: 'invoice.overdue', data: { id, amount } }.
// - Nothing to report: return []. The runner posts a heartbeat instead.
// - Throw when the source fails: the tick fails, Kortix retries it, and the
//   check trigger alerts its watchers when it keeps failing.
// - Secrets: kortix.yaml apps.<slug>.secrets, then read process.env.<NAME>.
const WATCH_URL = process.env.WATCH_URL || 'https://www.githubstatus.com/api/v2/status.json';

async function check() {
  const response = await fetch(WATCH_URL, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('GET ' + WATCH_URL + ' answered ' + response.status);
  const body = await response.json();
  // page.updated_at moves only when the page itself changes: back to normal after an incident is a new event.
  return [{ name: 'status.changed', data: { url: WATCH_URL, status: body.status.description, changed_at: body.page.updated_at } }];
}

module.exports = { check };
`;

const watcherDockerfile = (name: string) => `# The ${name} watcher: Kortix calls POST /tick on a schedule. Edit watch.js.
FROM ${WATCHER_NODE}
WORKDIR /app
COPY runner.js watch.js ./
`;

/**
 * `apps/<name>/server.js`: a connector App's server. It speaks the Kortix
 * connector contract (GET /kortix/connector, POST /kortix/actions/<name>) and,
 * on POST /tick, polls for new events and posts only the types some trigger
 * listens to. String.raw keeps it verbatim: no backticks, no `${`.
 */
const CONNECTOR_SERVER = String.raw`// Kortix connector server: edit connector.js, not this file.
//
// Kortix reads GET /kortix/connector when the App deploys: the actions and
// events connector.js declares. An agent's action call arrives as
// POST /kortix/actions/<name> with { input, account: { label, credential } }:
// the credential of the account the call runs on, for this one call.
// POST /tick (an "every" trigger that targets this App) runs poll() and posts
// the events some trigger listens to as connector.<slug>.<type>.
const http = require('node:http');
const connector = require('./connector.js');

const PORT = Number(process.env.PORT || 3000);
const EVENTS_URL = String(process.env.KORTIX_APP_EVENTS_URL || '');
const BASE = EVENTS_URL.replace(/\/events$/, '');
const AUTH = { authorization: 'Bearer ' + process.env.KORTIX_APP_TOKEN, 'content-type': 'application/json' };

function manifest() {
  return {
    events: connector.events || [],
    actions: Object.entries(connector.actions || {}).map(function (entry) {
      const action = entry[1];
      return { name: entry[0], title: action.title, description: action.description, risk: action.risk, input_schema: action.input_schema };
    }),
  };
}

function read(req) {
  return new Promise(function (resolve) {
    let body = '';
    req.on('data', function (chunk) { body += chunk; });
    req.on('end', function () { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { resolve({}); } });
  });
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function listened() {
  const response = await fetch(BASE + '/connector-subscriptions', { headers: AUTH });
  if (!response.ok) throw new Error('subscriptions: ' + response.status);
  const types = new Set();
  for (const entry of (await response.json()).connectors) for (const type of entry.types) types.add(type);
  return types;
}

async function tick() {
  if (typeof connector.poll !== 'function') return { posted: 0 };
  const types = await listened();
  if (types.size === 0) return { posted: 0, reason: 'no trigger listens to any event of this connector' };
  // The connector's account for this one poll: ask again next time, never store it.
  const accountAnswer = await fetch(BASE + '/connector-account', { headers: AUTH });
  const account = accountAnswer.ok ? await accountAnswer.json() : { label: null, credential: null };
  const events = ((await connector.poll({ listened: types, account: account })) || []).filter(function (event) { return types.has(event.type); });
  if (events.length === 0) return { posted: 0 };
  const response = await fetch(BASE + '/connector-events', { method: 'POST', headers: AUTH, body: JSON.stringify({ events: events.slice(0, 50) }) });
  return { posted: events.length, status: response.status, answer: await response.json().catch(function () { return null; }) };
}

http.createServer(async function (req, res) {
  try {
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && path === '/kortix/connector') return send(res, 200, manifest());
    if (req.method === 'POST' && path.indexOf('/kortix/actions/') === 0) {
      const name = decodeURIComponent(path.slice('/kortix/actions/'.length));
      const action = (connector.actions || {})[name];
      if (!action) return send(res, 404, { error: 'No action ' + name });
      const body = await read(req);
      return send(res, 200, await action.run(body.input || {}, body.account || {}));
    }
    if (req.method === 'POST' && path === '/tick') return send(res, 200, await tick());
    send(res, 404, { error: 'Not found' });
  } catch (error) {
    console.error('[connector]', error);
    send(res, 500, { error: String((error && error.message) || error) });
  }
}).listen(PORT, function () { console.log('[connector] listening on ' + PORT); });
`;

const CONNECTOR_DEFINITION = String.raw`// What this connector emits and what it can do. Edit this file, then
// kortix apps deploy: Kortix reads it again on every deploy.
//
// events: each one lands in the workspace log as connector.<slug>.<type>,
// with "subject" and "data" as you post them. Triggers react to them.
// actions: agents call them through Kortix (kortix connectors call <slug> <name>),
// with the account's credential in account.credential for that one call.
// poll: optional. POST /tick calls it; return new events (each with a stable
// id: Kortix records an id once). Only the types a trigger listens to are posted.

module.exports = {
  events: [
    {
      type: 'item.created',
      title: 'Item created',
      description: 'A new item appeared in the source system.',
      subject: 'item:<id>',
      data: {
        name: { type: 'string', description: 'The item name.' },
        url: { type: 'string', description: 'Where to open it.' },
      },
    },
  ],

  actions: {
    'items.list': {
      title: 'List items',
      description: 'The newest items in the source system.',
      risk: 'read',
      input_schema: { type: 'object', properties: { limit: { type: 'number' } } },
      run: async function (input, account) {
        // Call the source system's API with account.credential here.
        return { items: [{ id: 'example-1', name: 'Example item' }].slice(0, input.limit || 10) };
      },
    },
  },

  poll: async function (context) {
    // Read what is new since the last poll and return it as events.
    // context.account.credential: the connector account's credential, for this poll only.
    // context.listened: the event types some trigger listens to.
    return [];
  },
};
`;

const connectorDockerfile = (name: string) => `# The ${name} connector: Kortix reads GET /kortix/connector on each deploy. Edit connector.js.
FROM ${WATCHER_NODE}
WORKDIR /app
COPY server.js connector.js ./
`;

export const APP_TEMPLATES: Record<string, AppTemplate> = {
  convex: {
    name: 'convex',
    // A Convex App is a whole backend (data, functions, realtime, files, schedules), not a database.
    defaultName: 'backend',
    summary: 'A self-hosted Convex backend: data on a volume, the client and HTTP-action services, and an admins-only dashboard tab.',
    blocks: (name) => ({
      [name]: {
        type: 'oci_image',
        image: CONVEX_BACKEND,
        // Convex advertises the App's own URLs to its clients.
        command: ['sh', '-c', 'cd /convex && CONVEX_CLOUD_ORIGIN=$KORTIX_APP_URL CONVEX_SITE_ORIGIN=$KORTIX_SERVICE_URL_SITE exec ./run_backend.sh'],
        labels: ['backend'],
        // Its root page is a plain-text banner: an icon card; the Dashboard tab is the UI.
        display: { preview: 'none' },
        always_on: true,
        vm: { cpu: 1, memory_gb: 1, disk_gb: 10 },
        mounts: [{ source: 'data', destination: '/convex/data', initial_size_gb: 10 }],
        http_service: { internal_port: 3210, access: 'public', checks: [{ type: 'http', path: '/version', grace_period_s: 5 }] },
        services: [{ name: 'site', internal_port: 3211, access: 'public' }],
        env: { DO_NOT_REQUIRE_SSL: '1', DISABLE_BEACON: '1' },
      },
      [`${name}-dashboard`]: {
        path: `apps/${name}/dashboard`,
        type: 'dockerfile',
        command: ['node', '/kortix/start.js'],
        labels: ['backend', 'dashboard'],
        // A tab of the backend's detail, not a card of its own.
        display: { parent: name },
        uses: [name],
        always_on: false,
        vm: { cpu: 1, memory_gb: 1 },
        http_service: { internal_port: 6791, access: 'admins' },
        secrets: { NEXT_PUBLIC_ADMIN_KEY: `${slugEnvName(name)}_ADMIN_KEY` },
      },
    }),
    files: (name) => ({
      [`apps/${name}/dashboard/Dockerfile`]: convexDashboardDockerfile(name),
      [`apps/${name}/dashboard/start.js`]: CONVEX_DASHBOARD_START,
    }),
    deployOrder: (name) => [name, `${name}-dashboard`],
    // Derived from the backend's instance secret: rewritten on every launch, the same value while the volume lives.
    secrets: (name) => [
      { name: `${slugEnvName(name)}_ADMIN_KEY`, app: name, command: ['sh', '-c', 'cd /convex && ./generate_admin_key.sh'] },
    ],
    nextSteps: (name) => [
      `mkdir -p apps/${name} && cd apps/${name} && npm i convex@${CONVEX_CLI_VERSION}   # the App's code: apps/${name}/convex (any folder works; this is the default)`,
      `export CONVEX_SELF_HOSTED_URL=<${name} URL> CONVEX_SELF_HOSTED_ADMIN_KEY="$${slugEnvName(name)}_ADMIN_KEY"   # in apps/${name}, for the convex CLI (a session has the secret in its env)`,
      `kortix apps auth-env ${name} | while IFS='=' read -r k v; do printf '%s' "$v" | npx convex env set "$k"; done   # Kortix sign-in`,
      `npx convex@${CONVEX_CLI_VERSION} deploy   # push your functions (convex/auth.config.ts: the kortix-apps skill, sign-in)`,
      `Apps tab → ${name} → Dashboard   # the Convex dashboard, signed in (project admins)`,
    ],
  },
};

APP_TEMPLATES.watcher = {
  name: 'watcher',
  defaultName: 'watcher',
  summary: 'A 24/7 watcher: Kortix calls its check on a schedule, and it posts App events only when something changed.',
  blocks: (name) => ({
    [name]: {
      path: `apps/${name}`,
      type: 'dockerfile',
      command: ['node', 'runner.js'],
      labels: ['watcher'],
      // A background App: no card, an overview in the Background list.
      display: { preview: 'none' },
      // On demand: it runs only while a check runs.
      always_on: false,
      idle_timeout_seconds: 120,
      vm: { cpu: 1, memory_gb: 1, disk_gb: 1 },
      http_service: { internal_port: 3000, access: 'app', checks: [{ type: 'http', path: '/health' }] },
    },
  }),
  files: (name) => ({
    [`apps/${name}/Dockerfile`]: watcherDockerfile(name),
    [`apps/${name}/runner.js`]: WATCHER_RUNNER,
    [`apps/${name}/watch.js`]: WATCHER_CHECK,
  }),
  deployOrder: (name) => [name],
  nextSteps: (name) => [
    `apps/${name}/watch.js   # edit check(): what to watch; it returns what is true now`,
    `kortix apps deploy apps/${name}   # after each edit`,
    `kortix triggers add ${name}-work --type log --event "app.${name}.status.changed" --expect-event-within 30m --prompt "…" --apply   # the work, first`,
    `kortix apps events emit ${name} status.changed --data '{"status":"Test"}' --wait   # prove the work runs (a test- id)`,
    `kortix triggers add ${name}-check --every 5m --target-app ${name} --target-path /tick --apply   # then the check: no session, no model`,
    `kortix apps events ${name}   # what each check posted and what came of it`,
  ],
};

APP_TEMPLATES.connector = {
  name: 'connector',
  defaultName: 'connector',
  summary: 'Your own connector: it declares the events it emits and the actions agents can call, and Kortix treats it like any connector.',
  blocks: (name) => ({
    [name]: {
      path: `apps/${name}`,
      type: 'dockerfile',
      command: ['node', 'server.js'],
      labels: ['connector'],
      // A background App: no card, an overview in the Background list.
      display: { preview: 'none' },
      // On demand: it wakes for an action call, a manifest read or a poll.
      always_on: false,
      idle_timeout_seconds: 120,
      vm: { cpu: 1, memory_gb: 1, disk_gb: 1 },
      http_service: { internal_port: 3000, access: 'app', checks: [{ type: 'http', path: '/health' }] },
    },
  }),
  files: (name) => ({
    [`apps/${name}/Dockerfile`]: connectorDockerfile(name),
    [`apps/${name}/server.js`]: CONNECTOR_SERVER,
    [`apps/${name}/connector.js`]: CONNECTOR_DEFINITION,
  }),
  deployOrder: (name) => [name],
  nextSteps: (name) => [
    `apps/${name}/connector.js   # its events, its actions, and poll() when the source cannot push`,
    `kortix apps deploy apps/${name}   # Kortix reads GET /kortix/connector on every deploy`,
    `kortix.yaml: connectors: - slug: ${name}, provider: app, app: ${name}   # then kortix ship`,
    `kortix triggers add ${name}-new --type log --event "connector.${name}.item.created" --prompt "New item {{ event.data.name }}" --apply   # react to its events`,
    `kortix triggers add ${name}-poll --every 5m --target-app ${name} --target-path /tick --apply   # poll, if the source cannot push`,
    `kortix connectors call ${name} items.list '{"limit":5}'   # call its actions`,
  ],
};

export function appTemplate(name: string): AppTemplate | null {
  return APP_TEMPLATES[name] ?? null;
}
