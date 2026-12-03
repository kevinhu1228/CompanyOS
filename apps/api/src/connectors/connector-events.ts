/**
 * What a connector says it emits. Every connector kind declares its events in
 * this one shape: a channel in code (`PHONE_EVENTS`), a workspace App in its
 * manifest (`GET /kortix/connector`, app-connector.ts). The event catalog
 * (`GET /workspaces/:id/events/catalog`) and the trigger picker read it.
 */
export interface ConnectorEventType {
  /** The full type as it lands in the log: 'phone.call.incoming', 'connector.pipedrive.deal.won'. */
  type: string;
  /** Short label for the picker: 'Incoming call'. */
  title: string;
  /** One sentence: what happened. */
  description: string;
  /** The subject pattern: 'phone:<number>:<counterpart>'. */
  subject: string;
  /** Top-level data fields a trigger's prompt reads as {{ event.data.<field> }}. */
  data: Record<string, { type: ConnectorEventFieldType; description: string }>;
  /** 'always' (default) or 'when_listened' (recorded only while a trigger names the type). */
  recorded?: 'always' | 'when_listened';
}

export type ConnectorEventFieldType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export const CONNECTOR_EVENT_FIELD_TYPES: readonly ConnectorEventFieldType[] = ['string', 'number', 'boolean', 'object', 'array'];
