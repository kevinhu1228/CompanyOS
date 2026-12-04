/**
 * Server-side Slack file proxy — the binary/multipart ops the Connector gateway
 * (JSON in/out) can't carry, done with the bot token SERVER-SIDE so the sandbox
 * never holds it. Backs the in-sandbox `slack download` + `slack send --file`
 * once the token is pulled from the box (KORTIX-206 Phase C2).
 */
import { gateChannelRead } from '../../connectors/channel-read-scope';
import type { SlackReadDeps } from '../../connectors/slack-visibility';
import { dbSlackReadDeps } from '../../connectors/slack-visibility-db';
import { DOWNLOAD_TOO_LARGE, readCapped } from '../core/download';
import { loadSlackTokenForProject } from '../install-store';
import { getFileInfo } from '../slack-api';
import { logger } from '../../lib/logger';
import { normalizeJsonObject } from '../../shared/json';

const SLACK_API = 'https://slack.com/api';
// Only ever attach the bot token to Slack's FILE-serving hosts — `url` is
// caller-supplied, so this is the SSRF guard that stops the token leaking to an
// arbitrary origin. Narrowed from the apex `slack.com` (where `/api/*` lives,
// reachable with the bot token attached) to the file subdomains only. See S3-2.
const SLACK_HOST = /^(files|files-origin|files-priv|files-private|files-public)\.slack\.com$/i;
/**
 * A file URL names its file: `/files-pri/<team>-<file>/[download/]<name>`
 * (`url_private`, `url_private_download`) or `/files-tmb/<team>-<file>-<hash>/<name>`
 * (a thumbnail).
 */
const SLACK_FILE_PATH = /^\/files-(?:pri|tmb)\/T[A-Z0-9]+-(F[A-Z0-9]+)(?:-[a-z0-9]+)?\/(?:download\/)?[^/]+$/;

export type FileProxyStatus = 400 | 403 | 404 | 413 | 429 | 502;
export type FileProxyError = { ok: false; error: string; status: FileProxyStatus };

/** A failed download carries its upstream cause: the real status (null when
 * the fetch never got an answer) and a short body excerpt. */
interface DownloadFailure {
  ok: false;
  upstreamStatus: number | null;
  summary: string;
}

/** Up to 200 bytes of an upstream error body, whitespace-flattened: the only
 * evidence a failed download leaves, and often the only text Slack sends. */
async function errorExcerpt(res: Response): Promise<string> {
  const raw = await res.text().catch(() => '');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * Fetch a Slack-hosted file, retrying exactly what slackApiCall retries: a 429
 * per its Retry-After (capped at 5 s) and, this being an idempotent GET, a 5xx
 * or unreachable host with the same attempt × 400 ms backoff. The files host
 * answers fast non-2xx under transient degradation (2026-10-05: 16 downloads
 * failed within 3 h, 8 back-to-back in one minute, clean 200s between bursts),
 * which a single unguarded fetch surfaced as a bare 502 with no log line.
 */
async function fetchSlackFile(url: string, token: string): Promise<{ ok: true; res: Response } | DownloadFailure> {
  let last: { upstreamStatus: number | null; summary: string } | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
    } catch (err) {
      const timedOut = (err as Error)?.name === 'TimeoutError';
      last = { upstreamStatus: null, summary: timedOut ? 'upstream unreachable (timed out)' : 'upstream unreachable (network error)' };
      if (attempt < 2) {
        await Bun.sleep(400);
        continue;
      }
      break;
    }
    if (res.ok) return { ok: true, res };
    const excerpt = await errorExcerpt(res);
    last = { upstreamStatus: res.status, summary: `upstream ${res.status}${excerpt ? `: ${excerpt}` : ''}` };
    if (attempt === 2) break;
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after')) || attempt;
      if (retryAfter > 5) break; // too long to hold the request: answer 429 now
      await Bun.sleep(retryAfter * 1000);
      continue;
    }
    if (res.status >= 500) {
      await Bun.sleep(attempt * 400);
      continue;
    }
    break;
  }
  return { ok: false, upstreamStatus: last?.upstreamStatus ?? null, summary: last?.summary ?? 'upstream unreachable' };
}

/**
 * Fetch a Slack-hosted file with the project's bot token. SSRF-guarded, and
 * confined like a `file_info` read (connectors/slack-visibility.ts): only the
 * Kortix workspace holding the Slack workspace downloads, and a file shared
 * only in private conversations needs the person in one of them.
 */
export async function downloadSlackFile(
  projectId: string,
  url: string,
  /** The Kortix user the download is for: a file shared only in private conversations needs them in one. */
  userId: string | null = null,
  slack: SlackReadDeps = dbSlackReadDeps,
): Promise<{ ok: true; body: Uint8Array; contentType: string } | FileProxyError> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'invalid url', status: 400 };
  }
  if (parsed.protocol !== 'https:' || !SLACK_HOST.test(parsed.hostname)) {
    return { ok: false, error: 'url must be an https://*.slack.com file URL', status: 400 };
  }
  const fileId = SLACK_FILE_PATH.exec(parsed.pathname)?.[1];
  if (!fileId) {
    return { ok: false, error: 'url must be a Slack file URL (url_private or url_private_download)', status: 400 };
  }
  const token = await loadSlackTokenForProject(projectId);
  if (!token) return { ok: false, error: 'Slack not connected for this workspace', status: 404 };

  // The link first: a Kortix workspace that does not hold the Slack workspace
  // learns nothing from Slack, not even whether the file exists.
  const gate = await gateChannelRead(
    { projectId, userId, platform: 'slack', actionPath: 'file_info', args: { file: fileId }, risk: 'read' },
    undefined,
    slack,
  );
  if (gate.refusal) return { ok: false, error: gate.refusal.message, status: 403 };
  const info = await getFileInfo(token, fileId);
  if (!info.ok) return { ok: false, error: `Slack file ${fileId}: ${info.error ?? 'not found'}`, status: 404 };
  const answer = await gate.answer(info);
  if ('refusal' in answer) return { ok: false, error: answer.refusal.message, status: 403 };

  const dl = await fetchSlackFile(parsed.href, token);
  if (!dl.ok) {
    // One warn per download outcome, never per attempt (see the learnings
    // ledger): without it the upstream cause is guesswork from response
    // durations alone.
    logger.warn('[slack-file] download failed', {
      project_id: projectId,
      upstream_status: dl.upstreamStatus,
      summary: dl.summary,
    });
    // Map the upstream answer honestly instead of flattening every failure
    // into 502: 429 is rate limiting (the caller may retry), 403/404 mean this
    // token cannot serve this file (both declared responses); anything else,
    // and every unreachable/timeout answer, stays 502.
    const status: FileProxyStatus =
      dl.upstreamStatus === 429 ? 429 : dl.upstreamStatus === 403 ? 403 : dl.upstreamStatus === 404 ? 404 : 502;
    return { ok: false, error: `download failed: ${dl.summary}`, status };
  }
  const body = await readCapped(dl.res);
  if (!body) return { ok: false, error: DOWNLOAD_TOO_LARGE, status: 413 };
  return { ok: true, body, contentType: dl.res.headers.get('content-type') ?? 'application/octet-stream' };
}

/** At most this many files in one upload post. */
const MAX_UPLOAD_FILES = 10;
/** Decoded bytes of one upload post: four 20 MiB files, the factory Done reply's ceiling. */
const MAX_UPLOAD_BYTES = 80 * 1024 * 1024;

interface SlackUploadFile {
  filename: string;
  contentBase64: string;
  /** Shown above the file in Slack; the filename when absent. */
  title?: string;
}

type UploadError = { ok: false; error: string; status: 400 | 404 | 413 | 502 };

/**
 * The files of an upload body: `files: [{ filename, content_base64, title? }]`
 * (1 to MAX_UPLOAD_FILES), else the single-file body `filename` + `content_base64`.
 * Checked before any Slack call.
 */
export function readUploadFiles(body: Record<string, unknown>): { ok: true; files: SlackUploadFile[] } | UploadError {
  const entries = body.files === undefined ? [body] : body.files;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_UPLOAD_FILES) {
    return { ok: false, error: `files must hold 1 to ${MAX_UPLOAD_FILES} files`, status: 400 };
  }
  const files: SlackUploadFile[] = [];
  let bytes = 0;
  for (const entry of entries.map(normalizeJsonObject)) {
    const filename = typeof entry.filename === 'string' ? entry.filename : '';
    const content = entry.content_base64 ?? entry.contentBase64;
    const contentBase64 = typeof content === 'string' ? content : '';
    if (!filename || !contentBase64) {
      return { ok: false, error: 'every file needs filename and content_base64', status: 400 };
    }
    bytes += Buffer.byteLength(contentBase64, 'base64');
    files.push({ filename, contentBase64, ...(typeof entry.title === 'string' && entry.title ? { title: entry.title } : {}) });
  }
  if (bytes > MAX_UPLOAD_BYTES) {
    return { ok: false, error: `the files are larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB in total`, status: 413 };
  }
  return { ok: true, files };
}

/** Steps 1 and 2 of Slack's external upload for one file: reserve a URL, send the bytes. */
async function sendSlackFileBytes(
  token: string,
  file: SlackUploadFile,
): Promise<{ ok: true; posted: { id: string; title: string } } | UploadError> {
  const bytes = Buffer.from(file.contentBase64, 'base64');
  // Form-encoded: Slack's API for this method.
  const reserve = (await fetch(`${SLACK_API}/files.getUploadURLExternal`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ filename: file.filename, length: String(bytes.length) }),
    signal: AbortSignal.timeout(15_000),
  }).then((r) => r.json())) as { ok?: boolean; error?: string; upload_url?: string; file_id?: string };
  if (!reserve.ok || !reserve.upload_url || !reserve.file_id) {
    return { ok: false, error: reserve.error ?? 'getUploadURLExternal failed', status: 502 };
  }
  // The reserved URL is pre-signed: no token.
  const put = await fetch(reserve.upload_url, { method: 'POST', body: bytes, signal: AbortSignal.timeout(60_000) });
  if (!put.ok) return { ok: false, error: `upload failed: HTTP ${put.status}`, status: 502 };
  return { ok: true, posted: { id: reserve.file_id, title: file.title ?? file.filename } };
}

/**
 * Post files to Slack as ONE message, token server-side: each file is reserved
 * and uploaded, then one `files.completeUploadExternal` posts them all, in
 * order, with their titles and `comment` as the message text.
 */
export async function uploadSlackFiles(
  projectId: string,
  args: { channel: string; files: SlackUploadFile[]; comment?: string; threadTs?: string },
): Promise<{ ok: true; files: unknown } | UploadError> {
  if (!args.channel) return { ok: false, error: 'channel is required', status: 400 };
  const token = await loadSlackTokenForProject(projectId);
  if (!token) return { ok: false, error: 'Slack not connected for this workspace', status: 404 };

  const sent = await Promise.all(args.files.map((file) => sendSlackFileBytes(token, file)));
  const posted: Array<{ id: string; title: string }> = [];
  for (const result of sent) {
    if (!result.ok) return result;
    posted.push(result.posted);
  }

  const complete = (await fetch(`${SLACK_API}/files.completeUploadExternal`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      files: posted,
      channel_id: args.channel,
      ...(args.comment ? { initial_comment: args.comment } : {}),
      ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  }).then((r) => r.json())) as { ok?: boolean; error?: string; files?: unknown };
  if (!complete.ok) return { ok: false, error: complete.error ?? 'completeUploadExternal failed', status: 502 };
  return { ok: true, files: complete.files };
}
