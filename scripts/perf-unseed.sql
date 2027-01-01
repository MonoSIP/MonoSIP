-- Removes exactly the rows `perf-seed.sql` added.
BEGIN;
DELETE FROM call_events WHERE call_id LIKE 'perf-%';
DELETE FROM queue_events WHERE call_id LIKE 'perf-%';
DELETE FROM cdr WHERE call_id LIKE 'perf-%';
DELETE FROM recordings WHERE call_id LIKE 'perf-%';
DELETE FROM missed_calls WHERE target LIKE 'perf-%';
DELETE FROM audit_log WHERE action = 'perf.seed';
COMMIT;
ANALYZE;
