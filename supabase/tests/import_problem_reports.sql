-- ops #134 regression: import "Report a problem". Run against a disposable LOCAL
-- database with all migrations applied (including 20261203000001):
-- psql -X -h 127.0.0.1 -p 54322 -U postgres -d postgres -v ON_ERROR_STOP=1 -f supabase/tests/import_problem_reports.sql
BEGIN;

CREATE FUNCTION pg_temp.assert_ok(ok BOOLEAN, message TEXT) RETURNS VOID
LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'Import report test: %', message; END IF;
END;
$$;

-- Seed as a trusted writer (no JWT subject).
INSERT INTO auth.users (id, email, email_confirmed_at, raw_user_meta_data)
VALUES ('13400000-0000-4000-8000-00000000000a', 'reporter-a@example.test', now(), '{}'),
       ('13400000-0000-4000-8000-00000000000b', 'reporter-b@example.test', now(), '{}');
INSERT INTO public.groups (id, name, invite_code, created_by, settings)
VALUES ('13400000-0000-4000-8000-000000000010', 'Ward', 'QR0134', '13400000-0000-4000-8000-00000000000a',
        '{"roster_name_matching": {"mode": "ignore_trailing_numbers"}}');
INSERT INTO public.schedules (id, owner_id, group_id, year_month, image_url)
VALUES ('13400000-0000-4000-8000-000000000020', '13400000-0000-4000-8000-00000000000a',
        '13400000-0000-4000-8000-000000000010', '2026-12', 'a/1.jpg'),
       ('13400000-0000-4000-8000-000000000021', '13400000-0000-4000-8000-00000000000a', NULL, '2026-12', 'a/2.jpg'),
       ('13400000-0000-4000-8000-000000000022', '13400000-0000-4000-8000-00000000000b', NULL, '2026-12', 'b/1.jpg');

SELECT pg_temp.assert_ok(NOT public, 'support-attachments bucket is private')
FROM storage.buckets WHERE id = 'support-attachments';

SET LOCAL ROLE authenticated;

CREATE TEMP TABLE report_receipts (who TEXT, id UUID) ON COMMIT DROP;
GRANT ALL ON report_receipts TO authenticated, service_role;

DO $$
DECLARE
  a UUID := '13400000-0000-4000-8000-00000000000a';
  b UUID := '13400000-0000-4000-8000-00000000000b';
  a_photo TEXT := '13400000-0000-4000-8000-00000000000a/11111111-1111-4111-8111-111111111111.jpg';
  a_extra TEXT := '13400000-0000-4000-8000-00000000000a/22222222-2222-4222-8222-222222222222.jpg';
  b_photo TEXT := '13400000-0000-4000-8000-00000000000b/33333333-3333-4333-8333-333333333333.jpg';
  receipt UUID;
  seen INTEGER;
BEGIN
  -- Guests / anonymous callers are rejected.
  PERFORM set_config('request.jwt.claim.sub', '', true);
  BEGIN
    PERFORM public.submit_import_problem_report('no auth');
    RAISE EXCEPTION 'unauthenticated report was allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'authentication required' THEN RAISE; END IF;
  END;

  -- A uploads into own folder; cannot upload into B's folder.
  PERFORM set_config('request.jwt.claim.sub', a::TEXT, true);
  INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES
    ('support-attachments', a_photo, a::TEXT), ('support-attachments', a_extra, a::TEXT);
  BEGIN
    INSERT INTO storage.objects (bucket_id, name, owner_id)
    VALUES ('support-attachments', b::TEXT || '/44444444-4444-4444-8444-444444444444.jpg', a::TEXT);
    RAISE EXCEPTION 'upload into another user folder was allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  receipt := public.submit_import_problem_report('Row 3 merged two people', '13400000-0000-4000-8000-000000000020',
    ARRAY['王小明', ' 王小明 ', '', 'Lee 2'], '1.1.0 (ios)', ARRAY[a_photo, a_extra]);
  INSERT INTO report_receipts VALUES ('a', receipt);

  -- Personal schedule records 'personal' mode, no attachments needed.
  INSERT INTO report_receipts VALUES ('a-personal',
    public.submit_import_problem_report('Month detected wrong', '13400000-0000-4000-8000-000000000021'));

  -- B uploads own photo.
  PERFORM set_config('request.jwt.claim.sub', b::TEXT, true);
  INSERT INTO storage.objects (bucket_id, name, owner_id) VALUES ('support-attachments', b_photo, b::TEXT);

  -- ATTACK: B cannot read A's report rows.
  BEGIN
    PERFORM 1 FROM public.support_requests;
    RAISE EXCEPTION 'B could read support_requests';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- ATTACK: B cannot see A's photos (row-level filtered), only own.
  SELECT count(*) INTO seen FROM storage.objects WHERE bucket_id = 'support-attachments';
  PERFORM pg_temp.assert_ok(seen = 1, 'B sees only own attachment, saw ' || seen);
  SELECT count(*) INTO seen FROM storage.objects WHERE name IN (a_photo, a_extra);
  PERFORM pg_temp.assert_ok(seen = 0, 'B cannot read A photos');
  -- ATTACK: B cannot delete or overwrite A's photos.
  DELETE FROM storage.objects WHERE name = a_photo;
  UPDATE storage.objects SET owner_id = b::TEXT WHERE name = a_photo;
  -- ATTACK: B cannot attach A's photo to own report (would mail it to B's reply-to thread).
  BEGIN
    PERFORM public.submit_import_problem_report('steal', NULL, '{}', NULL, ARRAY[a_photo]);
    RAISE EXCEPTION 'B attached A photo';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid attachment' THEN RAISE; END IF;
  END;
  -- ATTACK: B cannot reference A's schedule.
  BEGIN
    PERFORM public.submit_import_problem_report('probe', '13400000-0000-4000-8000-000000000020');
    RAISE EXCEPTION 'B referenced A schedule';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'schedule not found' THEN RAISE; END IF;
  END;
  -- ATTACK: B cannot read the mail outbox.
  BEGIN
    PERFORM 1 FROM request_mail.outbox;
    RAISE EXCEPTION 'B could read the outbox';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Validation.
  BEGIN
    PERFORM public.submit_import_problem_report('   ');
    RAISE EXCEPTION 'blank description allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid message length' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.submit_import_problem_report('x', NULL, '{}', NULL,
      ARRAY[b_photo, b::TEXT || '/55555555-5555-4555-8555-555555555555.jpg', b::TEXT || '/66666666-6666-4666-8666-666666666666.jpg']);
    RAISE EXCEPTION 'three attachments allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'too many attachments' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.submit_import_problem_report('x', NULL, '{}', NULL, ARRAY[b::TEXT || '/77777777-7777-4777-8777-777777777777.jpg']);
    RAISE EXCEPTION 'non-uploaded attachment allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid attachment' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.submit_import_problem_report('x', NULL, ARRAY[repeat('n', 101)]);
    RAISE EXCEPTION 'long name allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid problem name' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.submit_import_problem_report('x', NULL, '{}', E'1.0\nX-Header: y');
    RAISE EXCEPTION 'bad app version allowed';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'invalid app version' THEN RAISE; END IF;
  END;

  INSERT INTO report_receipts VALUES ('b',
    public.submit_import_problem_report('My names are wrong', '13400000-0000-4000-8000-000000000022', '{}', '1.1.0', ARRAY[b_photo]));

  -- Shared hourly budget with the general support form (5/hour).
  PERFORM public.submit_support_request('general 1');
  PERFORM public.submit_support_request('general 2');
  PERFORM public.submit_import_problem_report('report 4');
  PERFORM public.submit_import_problem_report('report 5');
  BEGIN
    PERFORM public.submit_import_problem_report('report 6');
    RAISE EXCEPTION 'rate limit not applied';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'support request limit exceeded' THEN RAISE; END IF;
  END;
END;
$$;

RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);

-- A's photos are intact after B's attempts.
SELECT pg_temp.assert_ok(count(*) = 2 AND bool_and(owner_id = '13400000-0000-4000-8000-00000000000a'),
  'A photos untouched by B') FROM storage.objects WHERE name LIKE '13400000-0000-4000-8000-00000000000a/%';

SELECT pg_temp.assert_ok(
  r.category = 'import_problem' AND r.problem_names = ARRAY['Lee 2', '王小明']
  AND r.app_version = '1.1.0 (ios)' AND r.name_matching_mode = 'ignore_trailing_numbers'
  AND cardinality(r.attachment_paths) = 2, 'A report stored with snapshot fields')
FROM public.support_requests r JOIN report_receipts x ON x.id = r.id AND x.who = 'a';
SELECT pg_temp.assert_ok(r.name_matching_mode = 'personal' AND r.attachment_paths = '{}', 'personal mode stored')
FROM public.support_requests r JOIN report_receipts x ON x.id = r.id AND x.who = 'a-personal';

-- Operator mail carries the report fields; the customer receipt carries none of them.
SELECT pg_temp.assert_ok(
  o.kind = 'support' AND o.event = 'received' AND o.state = 'pending'
  AND o.payload->>'message' = 'Row 3 merged two people'
  AND o.payload->'problem_names' = '["Lee 2", "王小明"]'::jsonb
  AND o.payload->>'app_version' = '1.1.0 (ios)'
  AND o.payload->>'name_matching_mode' = 'ignore_trailing_numbers'
  AND jsonb_array_length(o.payload->'attachments') = 2
  AND o.operator_reply_to = 'reporter-a@example.test', 'operator outbox payload')
FROM request_mail.outbox o JOIN report_receipts x ON x.id = o.request_id AND x.who = 'a'
WHERE o.audience = 'operator';
SELECT pg_temp.assert_ok(
  NOT (o.payload ?| ARRAY['message', 'problem_names', 'attachments', 'app_version'])
  AND o.payload->>'category' = 'import_problem', 'customer payload minimal')
FROM request_mail.outbox o JOIN report_receipts x ON x.id = o.request_id AND x.who = 'a'
WHERE o.audience = 'customer';

-- General support requests keep their old payload shape.
SELECT pg_temp.assert_ok(NOT (o.payload ? 'problem_names') AND o.payload->>'message' = 'general 1',
  'general support payload unchanged')
FROM request_mail.outbox o JOIN public.support_requests r ON r.id = o.request_id
WHERE r.message = 'general 1' AND o.audience = 'operator';

-- Worker: delivered operator mail drops the report body; new failure code is kept.
SET LOCAL ROLE service_role;
CREATE TEMP TABLE claimed ON COMMIT DROP AS SELECT * FROM public.claim_request_notifications(10);
SELECT pg_temp.assert_ok(count(*) > 0, 'jobs claimed') FROM claimed;
SELECT public.finish_request_notification(c.id, c.claim_token, true, 'provider-test-1')
FROM claimed c JOIN report_receipts x ON x.id = c.request_id AND x.who = 'a' WHERE c.audience = 'operator';
SELECT public.finish_request_notification(c.id, c.claim_token, false, NULL, 'attachment_unavailable', true)
FROM claimed c JOIN report_receipts x ON x.id = c.request_id AND x.who = 'b' WHERE c.audience = 'operator';
RESET ROLE;
SELECT pg_temp.assert_ok(o.state = 'sent' AND NOT (o.payload ?| ARRAY['message', 'problem_names', 'attachments']),
  'sent operator payload redacted')
FROM request_mail.outbox o JOIN report_receipts x ON x.id = o.request_id AND x.who = 'a' WHERE o.audience = 'operator';
SELECT pg_temp.assert_ok(o.state = 'pending' AND o.failure_code = 'attachment_unavailable', 'attachment retry recorded')
FROM request_mail.outbox o JOIN report_receipts x ON x.id = o.request_id AND x.who = 'b' WHERE o.audience = 'operator';

ROLLBACK;
