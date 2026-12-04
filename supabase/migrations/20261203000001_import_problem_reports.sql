-- ops #134: "Report a problem" from the import (confirm schedule) screen.
-- Reuses public.support_requests and the request_mail outbox. Photos live in
-- the PRIVATE support-attachments bucket under `{user_id}/{uuid}.jpg`; only the
-- uploader can read their own objects, and only the server (service role)
-- reads them to attach them to the operator email.

alter table public.support_requests
  add column category text not null default 'support'
    check (category in ('support', 'import_problem')),
  -- Snapshot only; a later schedule deletion keeps the report.
  add column schedule_id uuid references public.schedules(id) on delete set null,
  add column problem_names text[] not null default '{}'
    check (cardinality(problem_names) <= 50),
  add column app_version text
    check (app_version is null or app_version ~ '^[0-9A-Za-z.+() _-]{1,40}$'),
  -- 'personal' when the schedule has no group; otherwise the group's
  -- roster_name_matching mode at the time of the report.
  add column name_matching_mode text
    check (name_matching_mode is null or char_length(name_matching_mode) <= 40),
  add column attachment_paths text[] not null default '{}'
    check (cardinality(attachment_paths) <= 2);

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('support-attachments', 'support-attachments', false, 5242880, array['image/jpeg'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "support_attachments_owner_insert" on storage.objects;
create policy "support_attachments_owner_insert" on storage.objects
for insert to authenticated
with check (
  bucket_id = 'support-attachments'
  and name like auth.uid()::text || '/%'
);

-- Upload uses INSERT ... RETURNING; the uploader may see only their own objects.
drop policy if exists "support_attachments_owner_read" on storage.objects;
create policy "support_attachments_owner_read" on storage.objects
for select to authenticated
using (
  bucket_id = 'support-attachments'
  and owner_id = auth.uid()::text
  and name like auth.uid()::text || '/%'
);

-- Lets the client remove an orphan upload when the report itself fails.
drop policy if exists "support_attachments_owner_delete" on storage.objects;
create policy "support_attachments_owner_delete" on storage.objects
for delete to authenticated
using (
  bucket_id = 'support-attachments'
  and owner_id = auth.uid()::text
  and name like auth.uid()::text || '/%'
);

create function public.submit_import_problem_report(
  p_message text,
  p_schedule_id uuid default null,
  p_problem_names text[] default '{}',
  p_app_version text default null,
  p_attachment_paths text[] default '{}'
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  sender uuid := auth.uid();
  receipt uuid;
  names text[];
  paths text[];
  matching text;
  schedule_group uuid;
  item text;
begin
  if sender is null then raise exception 'authentication required'; end if;
  if p_message is null or char_length(p_message) not between 1 and 2000 or p_message !~ '[^[:space:]]' then
    raise exception 'invalid message length';
  end if;
  if p_app_version is not null and p_app_version !~ '^[0-9A-Za-z.+() _-]{1,40}$' then
    raise exception 'invalid app version';
  end if;

  select coalesce(array_agg(distinct btrim(n)), '{}') into names
    from unnest(coalesce(p_problem_names, '{}')) as n
    where n is not null and btrim(n) <> '';
  if cardinality(names) > 50 then raise exception 'too many problem names'; end if;
  foreach item in array names loop
    if char_length(item) > 100 then raise exception 'invalid problem name'; end if;
  end loop;

  select coalesce(array_agg(distinct p), '{}') into paths
    from unnest(coalesce(p_attachment_paths, '{}')) as p;
  if cardinality(paths) > 2 then raise exception 'too many attachments'; end if;
  foreach item in array paths loop
    -- Only the caller's own, already-uploaded objects can be attached.
    if item is null or item !~ ('^' || sender::text || '/[0-9a-f-]{36}\.jpg$') or not exists (
      select 1 from storage.objects o
      where o.bucket_id = 'support-attachments' and o.name = item and o.owner_id = sender::text
    ) then
      raise exception 'invalid attachment';
    end if;
  end loop;

  if p_schedule_id is not null then
    select s.group_id into schedule_group from public.schedules s
      where s.id = p_schedule_id and s.owner_id = sender;
    if not found then raise exception 'schedule not found'; end if;
    if schedule_group is null then
      matching := 'personal';
    else
      select coalesce(g.settings->'roster_name_matching'->>'mode', 'exact') into matching
        from public.groups g where g.id = schedule_group;
      matching := left(coalesce(matching, 'exact'), 40);
    end if;
  end if;

  -- Same per-sender budget as the general support form.
  perform pg_advisory_xact_lock(hashtextextended(sender::text, 2793));
  if (select count(*) from public.support_requests where user_id = sender and created_at >= now() - interval '1 hour') >= 5 then
    raise exception 'support request limit exceeded';
  end if;
  insert into public.support_requests(user_id, message, category, schedule_id, problem_names,
      app_version, name_matching_mode, attachment_paths)
    values (sender, btrim(p_message), 'import_problem', p_schedule_id, names,
      p_app_version, matching, paths)
    returning id into receipt;
  return receipt;
end $$;
revoke all on function public.submit_import_problem_report(text, uuid, text[], text, text[]) from public, anon;
grant execute on function public.submit_import_problem_report(text, uuid, text[], text, text[]) to authenticated;

-- Same trigger function, now carrying the report fields to the operator only.
create or replace function request_mail.enqueue_request() returns trigger
language plpgsql security definer set search_path = '' as $$
declare verified_email text; data jsonb; customer_data jsonb; event_name text; request_kind text;
begin
  if tg_table_name = 'account_deletion_requests' then
    if new.status in ('action_required', 'rejected') and
       (new.operator_note is null or new.operator_note !~ '[^[:space:]]') then
      raise exception 'OPERATOR_NOTE_REQUIRED';
    end if;
    if new.status = 'completed' and exists (select 1 from auth.users where id = new.user_id) then
      raise exception 'AUTH_ACCOUNT_STILL_EXISTS';
    end if;
    if tg_op = 'UPDATE' and new.status = old.status then return new; end if;
    request_kind := 'deletion';
    event_name := case when tg_op = 'INSERT' then 'received' else new.status end;
    data := jsonb_build_object('status', new.status, 'note', new.operator_note,
      'requested_at', new.requested_at, 'due_at', new.requested_at + interval '30 days');
    customer_data := data;
  else
    request_kind := 'support'; event_name := 'received';
    data := jsonb_build_object('message', new.message, 'requested_at', new.created_at);
    if new.category = 'import_problem' then
      data := data || jsonb_build_object('category', new.category,
        'problem_names', to_jsonb(new.problem_names), 'app_version', new.app_version,
        'name_matching_mode', new.name_matching_mode, 'schedule_id', new.schedule_id,
        'attachments', to_jsonb(new.attachment_paths));
    end if;
    customer_data := jsonb_build_object('requested_at', new.created_at, 'category', new.category);
  end if;

  select email into verified_email from auth.users
    where id = new.user_id and email_confirmed_at is not null;
  insert into request_mail.contacts (request_id, email) values (new.id, verified_email)
    on conflict (request_id) do nothing;
  -- Existing cases use their original verified snapshot, including after auth deletion.
  select email into verified_email from request_mail.contacts where request_id = new.id;
  insert into request_mail.outbox (request_id, owner_id, kind, audience, event, operator_reply_to, payload)
    values (new.id, new.user_id, request_kind, 'operator', event_name, verified_email, data);
  insert into request_mail.outbox (request_id, owner_id, kind, audience, event, payload, state, failure_code)
    values (new.id, new.user_id, request_kind, 'customer', event_name, customer_data,
      case when verified_email is null then 'failed' else 'pending' end,
      case when verified_email is null then 'no_verified_contact' end);
  return new;
end $$;
revoke all on function request_mail.enqueue_request() from public, anon, authenticated;

-- Same as 20261107000001, plus: delivered operator mail also drops the problem
-- names/attachment paths from the outbox, and 'attachment_unavailable' is an
-- allowlisted failure code.
create or replace function public.finish_request_notification(p_id uuid, p_claim_token uuid,
  p_delivered boolean, p_provider_id text default null,
  p_failure_code text default null, p_retryable boolean default false)
returns boolean language plpgsql security definer set search_path = '' as $$
declare job request_mail.outbox%rowtype;
begin
  select * into job from request_mail.outbox
    where id = p_id and state = 'sending' and claim_token = p_claim_token for update;
  if not found then return false; end if;
  if p_delivered then
    if p_provider_id is null or char_length(p_provider_id) not between 1 and 200 then
      raise exception 'PROVIDER_ID_REQUIRED';
    end if;
    update request_mail.outbox set state = 'sent', sent_at = now(),
      provider_id = p_provider_id, claim_token = null, lease_until = null, failure_code = null,
      payload = payload - array['message', 'problem_names', 'attachments'], operator_reply_to = null
      where id = p_id;
    if job.audience = 'customer' and (job.kind = 'support' or job.event = 'completed') then
      delete from request_mail.contacts where request_id = job.request_id;
      if job.event = 'completed' then
        update request_mail.outbox set state = 'failed', failure_code = 'contact_purged',
          claim_token = null, lease_until = null
          where request_id = job.request_id and audience = 'customer'
            and state in ('pending', 'sending') and id <> p_id;
      end if;
    end if;
  else
    update request_mail.outbox set
      state = case when p_retryable and attempts < 8
        and first_attempt_at > now() - interval '23 hours' then 'pending' else 'failed' end,
      available_at = now() + make_interval(secs => least(3600, 30 * (2 ^ attempts)::integer)),
      claim_token = null, lease_until = null,
      failure_code = case when p_failure_code in ('provider_rejected', 'provider_unavailable',
        'provider_timeout', 'provider_response', 'invalid_envelope', 'no_verified_contact',
        'attachment_unavailable')
        then p_failure_code else 'delivery_failed' end
    where id = p_id;
  end if;
  return true;
end $$;
revoke all on function public.finish_request_notification(uuid, uuid, boolean, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.finish_request_notification(uuid, uuid, boolean, text, text, boolean)
  to service_role;

comment on column public.support_requests.attachment_paths is
  'Object names in the private support-attachments bucket. Delete these objects during account deletion.';
