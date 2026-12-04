/**
 * kortix_change_requests: the project's change requests, a change to the
 * project files that is open until it merges or closes. List them one
 * bounded page at a time (`limit`, `cursor` → `next_cursor`),
 * read one (its summary, how many files it changes, and whether it can merge),
 * merge one once the person agreed, or close one. An agent with the project
 * files opens a change request; this tool never opens one.
 * A My Kortix platform tool (`platform.ts`): every action is one or two
 * `kortix cr …` commands.
 */
import { capRows, cliArgProblem, cliJson, cliRun, fail, memberName, ok, projectHref, projectRoster, sessionHref, type PlatformToolContext } from './platform'

const TOOL = 'kortix_change_requests' as const
const ACTIONS = ['list', 'get', 'merge', 'close'] as const
const STATUSES = ['open', 'merged', 'closed', 'all'] as const

/** One change request as `kortix cr ls --json` and `kortix cr show --json` print it. */
interface ChangeRequestRow {
  cr_id?: string
  number?: number
  title?: string
  description?: string | null
  status?: string
  base_ref?: string
  head_ref?: string
  origin_session_id?: string | null
  created_by?: string | null
  created_at?: string
  merged_at?: string | null
  closed_at?: string | null
  /** `'auto'` when the request merged by itself. Absent otherwise and on an older API. */
  merge_mode?: 'manual' | 'auto'
  /** What auto-merge did with it: merged, held with `code`, `reason` and `retryable`, or checking (a check runs now). Absent when it did not run. */
  auto_merge?: { status: 'merged' | 'held' | 'checking'; code: string | null; reason: string | null; retryable?: boolean; [key: string]: unknown }
}

/** `kortix cr show --json`: the request, and for an open one whether it can merge. */
interface ShowAnswer {
  change_request?: ChangeRequestRow
  merge_preview?: { can_merge?: boolean; can_fast_forward?: boolean; conflicts?: string[]; is_up_to_date?: boolean } | null
}

/** The Review tab with this request open (`?id=cr:<cr_id>`, the Review Center's item id). */
function reviewHref(context: PlatformToolContext, cr?: ChangeRequestRow): string {
  // The Inbox's Review tab (2026-11-08); `/review` still redirects there.
  return projectHref(context.env, cr?.cr_id ? `/inbox?view=review&id=${encodeURIComponent(`cr:${cr.cr_id}`)}` : '/inbox?view=review')
}

/** `refs/heads/main` → `main`. */
function branch(ref: string | undefined): string | null {
  return ref ? ref.replace(/^refs\/heads\//, '') : null
}

const label = (cr: ChangeRequestRow) => `#${cr.number ?? '?'}`

/** User id → display name, from the project's members; empty when the person may not read them. */
async function authors(context: PlatformToolContext): Promise<Map<string, string>> {
  const roster = (await projectRoster(context)) ?? []
  return new Map(roster.filter((m) => m.user_id).map((m) => [m.user_id!, memberName(m)]))
}

function summary(cr: ChangeRequestRow, names: Map<string, string>) {
  return {
    number: cr.number ?? null,
    cr_id: cr.cr_id ?? null,
    title: cr.title ?? '',
    author: (cr.created_by && names.get(cr.created_by)) || null,
    status: cr.status ?? null,
    from: branch(cr.head_ref),
    into: branch(cr.base_ref),
    session_id: cr.origin_session_id ?? null,
    opened_at: cr.created_at ?? null,
    ...(cr.merge_mode ? { merge_mode: cr.merge_mode } : {}),
    ...(cr.auto_merge ? { auto_merge: cr.auto_merge } : {}),
  }
}

/** `list` returns one page: at most LIST_DEFAULT_LIMIT rows unless the call asks for more, never above LIST_MAX_LIMIT. */
const LIST_DEFAULT_LIMIT = 50
const LIST_MAX_LIMIT = 100
/** A title longer than this is cut. */
const TITLE_MAX = 200
/**
 * The most bytes the page's rows may take in the tool output (`toolText`
 * prints two-space JSON). `runTool` cuts an output over 49 KB to its head,
 * which is not parseable JSON: rows past this budget
 * move to the next page instead, so the result always stays whole.
 */
const ROWS_BYTE_BUDGET = 36_000

/** A `limit` argument as a page size, or the default. */
function pageSize(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
  return Number.isInteger(n) && n >= 1 ? Math.min(n, LIST_MAX_LIMIT) : LIST_DEFAULT_LIMIT
}

/**
 * One page of change requests, newest first, from `kortix cr ls --limit --cursor`.
 * A CLI that predates `--limit` ignores it and sends every row: the page is cut
 * here too, after `cursor`, so the result stays bounded and valid JSON either way.
 */
async function list(status: string, limit: number, cursor: string | null, context: PlatformToolContext) {
  const args = ['cr', 'ls', `--status=${status}`, `--limit=${limit}`, ...(cursor ? [`--cursor=${cursor}`] : []), '--json']
  const read = await cliJson<{ change_requests?: ChangeRequestRow[]; next_cursor?: string | null }>(args, context)
  if ('error' in read) return fail(TOOL, 'list', 'Could not list the change requests', read.error, context)
  const all = Array.isArray(read.value.change_requests) ? read.value.change_requests : []
  const after = cursor ? all.filter((cr) => typeof cr.number === 'number' && cr.number < Number(cursor)) : all
  const names = after.length > 0 ? await authors(context) : new Map<string, string>()
  const rows: ChangeRequestRow[] = []
  const out: Array<ReturnType<typeof summary>> = []
  let bytes = 2
  for (const cr of after.slice(0, limit)) {
    const row = summary(cr, names)
    const line = row.title.length > TITLE_MAX ? { ...row, title: `${row.title.slice(0, TITLE_MAX - 1)}…` } : row
    // As `toolText` prints it: two-space JSON, a row three levels deep.
    const size = Buffer.byteLength(JSON.stringify(line, null, 2).replaceAll('\n', '\n      ')) + 8
    if (out.length > 0 && bytes + size > ROWS_BYTE_BUDGET) break
    bytes += size
    rows.push(cr)
    out.push(line)
  }
  const cut = after.length > rows.length
  const last = rows[rows.length - 1]?.number
  const nextCursor = cut ? (typeof last === 'number' ? String(last) : null) : (read.value.next_cursor ?? null)
  const word = status === 'all' ? '' : `${status} `
  const count = rows.length === 1 ? `1 ${word}change request` : `${rows.length} ${word}change requests`
  return ok(
    TOOL,
    'list',
    {
      title: nextCursor ? `${count}, newest first; more on the next page` : count,
      rows: capRows(
        rows.map((cr) => {
          const author = summary(cr, names).author
          return { title: `${label(cr)} ${cr.title ?? ''}`.trim(), ...(author ? { detail: author } : {}), ...(cr.status ? { badge: cr.status } : {}), href: reviewHref(context, cr) }
        }),
      ),
      links: [{ label: 'Review', href: reviewHref(context) }],
    },
    {
      change_requests: out,
      count: out.length,
      truncated: nextCursor !== null,
      next_cursor: nextCursor,
      ...(nextCursor ? { note: 'More change requests exist. Call list again with cursor set to next_cursor for the next page.' } : {}),
    },
  )
}

/** One request, or the failed result to return. */
async function show(id: string, action: string, context: PlatformToolContext) {
  const read = await cliJson<ShowAnswer>(['cr', 'show', id, '--json'], context)
  if ('error' in read) return { failed: await fail(TOOL, action, `Could not read change request ${id}`, read.error, context) }
  const cr = read.value.change_request
  if (!cr) return { failed: await fail(TOOL, action, `Could not read change request ${id}`, { kind: 'failed', message: 'The command answered with no change request.' }, context) }
  return { cr, preview: read.value.merge_preview ?? null }
}

/** Files, additions and deletions in a unified diff. */
function patchStats(patch: string): { files: number; additions: number; deletions: number } {
  let files = 0
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) files += 1
    else if (line.startsWith('+') && !line.startsWith('+++')) additions += 1
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1
  }
  return { files, additions, deletions }
}

/** Whether an open request can merge, as one plain line. */
function mergeLine(preview: ShowAnswer['merge_preview']): string | null {
  if (!preview) return null
  if (preview.is_up_to_date) return 'Nothing to merge: the change is already in.'
  if (preview.can_merge) return 'Ready to merge, no conflicts.'
  const conflicts = preview.conflicts ?? []
  return conflicts.length > 0 ? `Cannot merge: ${conflicts.length === 1 ? '1 file conflicts' : `${conflicts.length} files conflict`}.` : 'Cannot merge yet.'
}

async function get(id: string, context: PlatformToolContext) {
  const read = await show(id, 'get', context)
  if ('failed' in read) return read.failed
  const { cr, preview } = read
  const diff = await cliJson<{ patch?: string }>(['cr', 'diff', id, '--json'], context)
  const stats = 'error' in diff ? null : patchStats(typeof diff.value.patch === 'string' ? diff.value.patch : '')
  const names = await authors(context)
  const base = summary(cr, names)
  const description = (cr.description ?? '').trim()
  const merge = cr.status === 'open' ? mergeLine(preview) : null
  return ok(
    TOOL,
    'get',
    {
      title: `${label(cr)} ${cr.title ?? ''}`.trim(),
      ...(description ? { subtitle: description.length > 280 ? `${description.slice(0, 277)}…` : description } : {}),
      rows: [
        ...(stats ? [{ title: stats.files === 1 ? '1 file changed' : `${stats.files} files changed`, detail: `+${stats.additions} −${stats.deletions}` }] : []),
        ...(merge ? [{ title: merge, ...(preview?.can_merge ? { badge: 'ready' } : preview?.is_up_to_date ? {} : { badge: 'blocked' }) }] : []),
        ...(base.author ? [{ title: `Opened by ${base.author}` }] : []),
        { title: 'Status', badge: cr.status ?? 'unknown' },
      ],
      links: [
        { label: 'Review', href: reviewHref(context, cr) },
        ...(cr.origin_session_id ? [{ label: 'Session that made it', href: sessionHref(context.env, cr.origin_session_id) }] : []),
      ],
    },
    {
      ...base,
      summary: description.slice(0, 4000),
      files_changed: stats?.files ?? null,
      additions: stats?.additions ?? null,
      deletions: stats?.deletions ?? null,
      can_merge: cr.status === 'open' ? (preview?.can_merge ?? null) : null,
      conflicts: preview?.conflicts ?? [],
    },
  )
}

/**
 * The request as the API answers after a merge or a close, so `status` never sits
 * next to an older `auto_merge`. When that read fails or still shows the old
 * state, the earlier read keeps its fields except `merge_mode` and `auto_merge`,
 * which described the open request.
 */
async function after(id: string, status: 'merged' | 'closed', cr: ChangeRequestRow, context: PlatformToolContext) {
  const read = await cliJson<ShowAnswer>(['cr', 'show', id, '--json'], context)
  const fresh = 'error' in read ? undefined : read.value.change_request
  if (fresh?.status === status) return summary(fresh, new Map())
  const { merge_mode: _mode, auto_merge: _auto, ...kept } = summary(cr, new Map())
  return { ...kept, status }
}

async function merge(id: string, message: string, context: PlatformToolContext) {
  const read = await show(id, 'merge', context)
  if ('failed' in read) return read.failed
  const { cr } = read
  if (cr.status !== 'open') {
    return fail(TOOL, 'merge', `${label(cr)} is ${cr.status ?? 'not open'}`, { kind: 'invalid', message: `Change request ${label(cr)} is ${cr.status ?? 'not open'}: only an open one merges.` }, context)
  }
  const merged = await cliRun(['cr', 'merge', id, ...(message ? [`--message=${message}`] : [])], context)
  if ('error' in merged) return fail(TOOL, 'merge', `Could not merge ${label(cr)}`, merged.error, context)
  // The merge carried other open requests' commits too: the CLI names them on one line.
  const also = /Also merged ([#\d, ]+)/.exec(merged.text)?.[1]?.match(/#\d+/g) ?? []
  return ok(
    TOOL,
    'merge',
    {
      title: `Merged ${label(cr)} ${cr.title ?? ''}`.trim(),
      subtitle: also.length > 0 ? `${also.join(', ')} merged with it: their changes were part of it.` : 'The change is in the project now.',
      links: [{ label: 'Review', href: reviewHref(context, cr) }],
    },
    { ...(await after(id, 'merged', cr, context)), also_merged: also },
  )
}

async function close(id: string, context: PlatformToolContext) {
  const read = await show(id, 'close', context)
  if ('failed' in read) return read.failed
  const { cr } = read
  if (cr.status !== 'open') {
    return ok(TOOL, 'close', { title: `${label(cr)} was already ${cr.status ?? 'closed'}`, links: [{ label: 'Review', href: reviewHref(context, cr) }] }, { ...summary(cr, new Map()), closed: false })
  }
  const closed = await cliRun(['cr', 'close', id], context)
  if ('error' in closed) return fail(TOOL, 'close', `Could not close ${label(cr)}`, closed.error, context)
  return ok(
    TOOL,
    'close',
    { title: `Closed ${label(cr)} ${cr.title ?? ''}`.trim(), subtitle: 'Nothing was merged. It can be reopened in Review.', links: [{ label: 'Review', href: reviewHref(context, cr) }] },
    { ...(await after(id, 'closed', cr, context)), closed: true },
  )
}

export default {
  description:
    "The project's change requests: a change to the project files, open until it merges or closes. " +
    'Actions: `list` (status: open (default) | merged | closed | all; limit: page size, default 50, at most 100; cursor: the next_cursor of the previous page. ' +
    'One page, newest first, each with its number, title, author and status; `truncated: true` and a `next_cursor` mean more exist); ' +
    '`get` (id: its summary, how many files it changes, and whether it can merge); `merge` (id, optional message); `close` (id: closes it without merging). ' +
    'id is the number ("3" or "#3") or the cr_id. ' +
    'Merging and closing change the project for everyone: first say what will merge or close, ask once, and merge only after the person agreed in this conversation, unless the person already said yes to this change. ' +
    'To make a change, hand it to an agent that has the project files: it opens the change request.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS], description: 'What to do.' },
      id: { type: 'string', description: 'For get, merge and close: the change request number ("3" or "#3") or its cr_id.' },
      status: { type: 'string', enum: [...STATUSES], description: 'For list: which ones. Default open.' },
      limit: { type: 'integer', minimum: 1, maximum: LIST_MAX_LIMIT, description: `For list: how many per page. Default ${LIST_DEFAULT_LIMIT}, at most ${LIST_MAX_LIMIT}.` },
      cursor: { type: 'string', description: 'For list: the next_cursor of the previous page, to read the next one.' },
      message: { type: 'string', description: 'For merge: the merge message. Optional.' },
    },
    required: ['action'],
  },
  async execute(args: Record<string, any>, context: PlatformToolContext) {
    const action = String(args.action ?? '')
    if (action === 'list') {
      const status = (STATUSES as readonly string[]).includes(args.status) ? String(args.status) : 'open'
      const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : typeof args.cursor === 'number' ? String(args.cursor) : null
      if (cursor !== null && !/^\d+$/.test(cursor)) return fail(TOOL, 'list', 'Which page?', { kind: 'invalid', message: 'cursor is the next_cursor a previous list returned.' }, context)
      return list(status, pageSize(args.limit), cursor, context)
    }
    if (!(ACTIONS as readonly string[]).includes(action)) return fail(TOOL, action, 'Unknown action', { kind: 'invalid', message: `Use one of: ${ACTIONS.join(', ')}.` }, context)
    const id = typeof args.id === 'string' ? args.id.trim().replace(/^#/, '') : typeof args.id === 'number' ? String(args.id) : ''
    if (!id) return fail(TOOL, action, 'Which change request?', { kind: 'invalid', message: 'Pass id: its number or cr_id, as list shows it.' }, context)
    const badId = cliArgProblem('id', id)
    if (badId) return fail(TOOL, action, 'Which change request?', { kind: 'invalid', message: badId }, context)
    if (action === 'get') return get(id, context)
    if (action === 'close') return close(id, context)
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    return merge(id, message, context)
  },
}
