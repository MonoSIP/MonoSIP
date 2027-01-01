-- Load-test data for the performance checks: a year of call history on a
-- mid-sized PBX. Every row is tagged "perf-" so `perf-unseed.sql` removes
-- exactly what this file added. Run inside the database the API uses:
--   psql "$DATABASE_URL" -v calls=100000 -f scripts/perf-seed.sql
\if :{?calls}
\else
\set calls 100000
\endif

BEGIN;

-- One in five calls is recorded.
INSERT INTO recordings (call_id, file_path, duration, size_bytes, created_at)
SELECT 'perf-' || n, '/data/recordings/perf-' || n || '.mp3', 30 + n % 600, 40000 + (n % 600) * 2000,
       now() - (n || ' minutes')::interval * 5
FROM generate_series(1, :calls) AS n
WHERE n % 5 = 0;

INSERT INTO cdr (call_id, started_at, answered_at, ended_at, direction, caller, callee, did,
                 extension_number, queue_number, disposition, duration, billsec, recording_id,
                 jitter, packet_loss, mos, wait_sec)
SELECT 'perf-' || n,
       t,
       CASE WHEN n % 4 <> 0 THEN t + interval '6 seconds' END,
       t + ((10 + n % 600) || ' seconds')::interval,
       (ARRAY['inbound', 'outbound', 'internal'])[1 + n % 3],
       CASE WHEN n % 3 = 0 THEN '+9053' || lpad((n % 90000000)::text, 8, '0') ELSE (100 + n % 300)::text END,
       CASE WHEN n % 3 = 1 THEN '0532' || lpad((n % 9000000)::text, 7, '0') ELSE (100 + (n * 7) % 300)::text END,
       CASE WHEN n % 3 = 0 THEN '+90212555' || lpad((n % 20)::text, 4, '0') END,
       (100 + n % 300)::text,
       CASE WHEN n % 6 = 0 THEN (300 + n % 5)::text END,
       (ARRAY['ANSWERED', 'ANSWERED', 'ANSWERED', 'NO ANSWER', 'BUSY', 'FAILED'])[1 + n % 6],
       10 + n % 600,
       CASE WHEN n % 4 <> 0 THEN 4 + n % 600 ELSE 0 END,
       r.id,
       (n % 40)::real, (n % 30)::real / 10, 3 + (n % 15)::real / 10,
       CASE WHEN n % 6 = 0 THEN n % 90 END
FROM generate_series(1, :calls) AS n
CROSS JOIN LATERAL (SELECT now() - (n || ' minutes')::interval * 5 AS t) AS s
LEFT JOIN recordings r ON r.call_id = 'perf-' || n;

INSERT INTO call_events (call_id, at, type, data)
SELECT 'perf-' || n, now() - (n || ' minutes')::interval * 5 + (k || ' seconds')::interval,
       (ARRAY['flow.node', 'queue.enter', 'agent.ring', 'agent.answer'])[k],
       jsonb_build_object('node', 'n' || k, 'perf', true)
FROM generate_series(1, :calls) AS n, generate_series(1, 4) AS k
WHERE n % 3 = 0;

INSERT INTO missed_calls (number, target, at, status, seen)
SELECT '+9053' || lpad((n % 90000000)::text, 8, '0'), 'perf-' || (100 + n % 300),
       now() - (n || ' minutes')::interval * 20, (ARRAY['pending', 'called', 'resolved'])[1 + n % 3], n % 2 = 0
FROM generate_series(1, :calls / 5) AS n;

INSERT INTO queue_events (queue, event, agent, call_id, data, at)
SELECT (300 + n % 5)::text, (ARRAY['ENTERQUEUE', 'CONNECT', 'COMPLETEAGENT', 'ABANDON', 'RINGNOANSWER'])[1 + n % 5],
       (100 + n % 40)::text, 'perf-' || n, jsonb_build_object('wait', n % 90, 'perf', true),
       now() - (n || ' minutes')::interval * 5
FROM generate_series(1, :calls) AS n
WHERE n % 2 = 0;

INSERT INTO audit_log (actor_type, action, object_type, object_id, after, ip, at)
SELECT 'admin', 'perf.seed', 'extension', n::text, jsonb_build_object('n', n), '198.51.100.' || (n % 250),
       now() - (n || ' minutes')::interval * 10
FROM generate_series(1, :calls / 5) AS n;

COMMIT;
ANALYZE;
