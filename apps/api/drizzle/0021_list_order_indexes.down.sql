-- Rollback for 0021_list_order_indexes (manual ops).
DROP INDEX IF EXISTS "voicemails_extension_at_idx";
DROP INDEX IF EXISTS "queue_events_at_idx";
DROP INDEX IF EXISTS "recordings_created_idx";
DROP INDEX IF EXISTS "audit_log_at_idx";
DROP INDEX IF EXISTS "missed_calls_at_idx";
