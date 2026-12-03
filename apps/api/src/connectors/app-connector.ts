/**
 * A workspace App as a connector (`provider: app`, `app: <slug>` in
 * kortix.yaml). The App serves one small HTTP contract and Kortix treats it
 * like any other connector:
 *
 * - `GET /kortix/connector` → its manifest: the actions it offers and the
 *   events it emits (read at catalog sync, `sync.ts`).
 * - `POST /kortix/actions/<name>` → one action call from the gateway, with
 *   the account's credential (gateway.ts).
 * - Events it posts to `POST /v1/workspaces/<id>/connectors/<slug>/events`
 *   with its App token land as `connector.<slug>.<type>`
 *   (app-connector-events.ts).
 *
 * The parser is strict on shape and bounded in size: a manifest an App serves
 * is untrusted input.
 */
import { typeSegment } from '../projects/surface';
import { CONNECTOR_EVENT_FIELD_TYPES, type ConnectorEventFieldType, type ConnectorEventType } from './connector-events';
import type { NormalizedAction, Risk } from './types';

export const APP_CONNECTOR_MANIFEST_PATH = '/kortix/connector';
export const appConnectorActionPath = (action: string) => `/kortix/actions/${encodeURIComponent(action)}`;

const MAX_ACTIONS = 200;
const MAX_EVENTS = 100;
const MAX_FIELDS = 50;
const NAME_RE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*){0,4}$/;
const RISKS: readonly Risk[] = ['read', 'write', 'destructive'];

/** The full log type of an App connector's event: `connector.<slug>.<type>`. */
export function appConnectorEventType(connectorSlug: string, type: string): string {
  return `connector.${typeSegment(connectorSlug)}.${type}`;
}

export interface AppConnectorManifest {
  actions: NormalizedAction[];
  events: ConnectorEventType[];
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/**
 * The manifest an App serves, checked: `{ actions?: [...], events?: [...] }`.
 * An error names the first entry that is wrong, so the connector shows why.
 */
export function parseAppConnectorManifest(json: unknown, connectorSlug: string): AppConnectorManifest | { error: string } {
  const root = record(json);
  if (!root) return { error: `${APP_CONNECTOR_MANIFEST_PATH} must answer a JSON object` };
  const rawActions = root.actions ?? [];
  const rawEvents = root.events ?? [];
  if (!Array.isArray(rawActions) || rawActions.length > MAX_ACTIONS) return { error: `actions must be a list of at most ${MAX_ACTIONS}` };
  if (!Array.isArray(rawEvents) || rawEvents.length > MAX_EVENTS) return { error: `events must be a list of at most ${MAX_EVENTS}` };

  const actions: NormalizedAction[] = [];
  const actionNames = new Set<string>();
  for (const [i, raw] of rawActions.entries()) {
    const entry = record(raw);
    const name = text(entry?.name, 120);
    if (!entry || !name || !NAME_RE.test(name)) return { error: `actions[${i}].name must be lower case words joined by . _ or -` };
    if (actionNames.has(name)) return { error: `actions[${i}].name "${name}" is listed twice` };
    actionNames.add(name);
    const risk = entry.risk === undefined ? 'write' : entry.risk;
    if (!RISKS.includes(risk as Risk)) return { error: `actions[${i}].risk must be read, write or destructive` };
    actions.push({
      path: name,
      name: text(entry.title, 200) ?? name,
      description: text(entry.description, 2000) ?? '',
      inputSchema: record(entry.input_schema),
      outputSchema: record(entry.output_schema),
      risk: risk as Risk,
      binding: { kind: 'app', action: name },
    });
  }

  const events: ConnectorEventType[] = [];
  const eventTypes = new Set<string>();
  for (const [i, raw] of rawEvents.entries()) {
    const entry = record(raw);
    const type = text(entry?.type, 120);
    if (!entry || !type || !NAME_RE.test(type)) return { error: `events[${i}].type must be lower case words joined by . _ or -, such as deal.won` };
    if (eventTypes.has(type)) return { error: `events[${i}].type "${type}" is listed twice` };
    eventTypes.add(type);
    const data: ConnectorEventType['data'] = {};
    const rawData = record(entry.data) ?? {};
    if (Object.keys(rawData).length > MAX_FIELDS) return { error: `events[${i}].data has more than ${MAX_FIELDS} fields` };
    for (const [field, spec] of Object.entries(rawData)) {
      const fieldSpec = record(spec);
      const fieldType = fieldSpec?.type;
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(field) || !CONNECTOR_EVENT_FIELD_TYPES.includes(fieldType as ConnectorEventFieldType)) {
        return { error: `events[${i}].data.${field} needs a name and a type (string, number, boolean, object or array)` };
      }
      data[field] = { type: fieldType as ConnectorEventFieldType, description: text(fieldSpec?.description, 500) ?? '' };
    }
    events.push({
      type: appConnectorEventType(connectorSlug, type),
      title: text(entry.title, 120) ?? type,
      description: text(entry.description, 500) ?? '',
      subject: text(entry.subject, 200) ?? '',
      data,
    });
  }
  return { actions, events };
}
