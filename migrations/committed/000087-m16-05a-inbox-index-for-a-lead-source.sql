--! Previous: sha1:334e6bcdef38f7ab00da35ee4009a93d712299e5
--! Hash: sha1:741689fc96684938adf7070a0acce09af16d55b8
--! Message: M16-05a inbox index for a lead source

--! no-transaction
-- M16-05a, second step (copy into migrations/current.sql only after 000086 is committed; commit it, then 000088 at once, in the
-- same pull request: see the note at the end).
-- The index of inbound.inbox for a lead source: the duplicate rule by body within 24 hours (05b) and the foreign key
-- inbox_lead_source_fkey. Built CONCURRENTLY, so leads and messages go on being written while it is built. A concurrent build
-- cannot run inside a transaction, nor beside any other statement of this file: this file is that one statement and nothing
-- else (so it cannot change platform.schema_version(); 000088 does).
-- If the build fails or is stopped it leaves an INVALID index of this name, and `if not exists` would then skip it on the next
-- run. 000088 refuses to go on while the index is missing or invalid; the repair is by hand, outside a transaction:
--   drop index concurrently if exists inbound.inbox_lead_source;   then run this file again.
create index concurrently if not exists inbox_lead_source on inbound.inbox (tenant_id, lead_source_id, body_hash, received_at)
  where lead_source_id is not null;
