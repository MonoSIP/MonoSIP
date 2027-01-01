-- Lists that are always read newest-first (missed calls, audit log, recordings,
-- queue events, a mailbox) had no index on their time column, so every page
-- sorted the whole table. Measured on 100k calls they still answer in a few
-- milliseconds, but the cost grows with every call the system ever handled.
-- Non-CONCURRENTLY form for drizzle transactional migrate (see 0020).
CREATE INDEX IF NOT EXISTS "missed_calls_at_idx" ON "missed_calls" ("at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_log_at_idx" ON "audit_log" ("at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "recordings_created_idx" ON "recordings" ("created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "queue_events_at_idx" ON "queue_events" ("at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "voicemails_extension_at_idx" ON "voicemails" ("extension_id","at");
