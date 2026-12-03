-- Migration: phone_call_media_host
--
-- A socket-mode phone call records the private host:port of the API replica
-- that holds its Telnyx media stream, so a client that connects to the call's
-- audio_url on another replica is proxied there (apps/api/src/channels/phone/media.ts).
-- Additive: a nullable column, no default, no backfill. Old code never reads it.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."phone_calls" ADD COLUMN "media_host" text;
