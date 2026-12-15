-- Keep the legacy template requirement on individual approvals. Only a
-- generation-checked folder decision can opt its members into batch naming.
alter table public.frame_upload_approvals
  add column folder_batch_name boolean not null default false;

create function public.valid_frame_upload_batch_name(p_name text,p_source text) returns boolean
language sql immutable security invoker set search_path='' as $$
  select coalesce(length(p_name) between 1 and 240
    and p_name !~ E'[/\\\\<>:"|?*]' and p_name !~ '[[:cntrl:]]'
    and p_name !~ '[[:space:].]$'
    and regexp_replace(regexp_replace(p_name,'\.[a-zA-Z0-9]{1,8}$',''),'[[:space:].]','','g') <> ''
    and lower(substring(p_name from '\.[a-zA-Z0-9]{1,8}$'))
      is not distinct from lower(substring(p_source from '\.[a-zA-Z0-9]{1,8}$')),false)
$$;
revoke all on function public.valid_frame_upload_batch_name(text,text) from public,anon,authenticated;
grant execute on function public.valid_frame_upload_batch_name(text,text) to service_role;

create or replace function public.decide_frame_upload(p_id uuid,p_workspace uuid,p_actor text,p_name text,p_decision text,
  p_conflict_id text default null,p_conflict_type text default null)
returns boolean language plpgsql security invoker set search_path=public as $$
declare r public.frame_upload_approvals; target text;
begin
  select * into r from public.frame_upload_approvals where id=p_id and workspace_id=p_workspace for update;
  if not found or r.state <> 'awaiting' then return false; end if;
  if not exists(select 1 from public.frame_upload_review_slots s where s.id=r.review_slot_id
    and s.workspace_id=r.workspace_id and s.project_id=r.project_id and s.current_approval_id=r.id) then return false; end if;
  if nullif(p_actor,'') is null or p_decision is null or p_decision not in ('new','replace','keep_both','skip') then
    raise exception 'Invalid upload decision';
  end if;
  if p_decision <> 'skip' and (case when r.folder_batch_name
      then not public.valid_frame_upload_batch_name(p_name,r.source_path)
      else (p_name is null or length(p_name)>240 or p_name !~ '^R&F_' or p_name ~ '[/\\]' or p_name ~ '[[:cntrl:]]') end) then
    raise exception 'Invalid client-facing filename';
  end if;
  if p_decision='replace' and (p_conflict_id is null or p_conflict_type is null or p_conflict_type not in ('file','version_stack')) then
    raise exception 'Replacement target required';
  end if;
  target := lower((r.source_payload->>'subfolder') || '/' || regexp_replace(r.source_payload->>'name','[^/]+$','') || coalesce(p_name,''));
  update public.frame_upload_approvals set state=case when p_decision='skip' then 'skipped' else 'approved' end,
    approved_name=p_name,decision=p_decision,approved_by=p_actor,approved_at=now(),
    conflict_id=p_conflict_id,conflict_type=p_conflict_type,destination_key=target,approval_version=approval_version+1,
    notice_dirty=true,updated_at=now() where id=p_id;
  if p_decision <> 'skip' then
    insert into public.dropbox_event_inbox(event_key,event_type,payload,source_cursor)
      values ('frame-approved:'||r.id||':'||(r.approval_version+1),'frameio_delivery',
        r.source_payload || jsonb_build_object('approvalRequestId',r.id,'approvalVersion',r.approval_version+1),'human-approval')
      on conflict(event_key) do nothing;
  end if;
  return true;
end $$;

create or replace function public.decide_frame_upload_folder(p_id uuid,p_workspace uuid,p_actor text,p_generation bigint,p_names jsonb,p_cancel boolean default false) returns boolean
language plpgsql security invoker set search_path=public as $$
declare f public.frame_upload_folder_reviews; pid uuid; m jsonb; r public.frame_upload_approvals; chosen text; chosen_path text; targets text[]:='{}';
begin
  select project_id into pid from public.frame_upload_folder_reviews where id=p_id and workspace_id=p_workspace;
  if not found then return false; end if;
  perform id from public.projects where id=pid and workspace_id=p_workspace and coalesce(status,'') not in ('archived','cancelled') for update;
  if not found then return false; end if;
  select * into f from public.frame_upload_folder_reviews where id=p_id for update;
  m:=public.frame_upload_folder_manifest(pid,f.folder_path);
  if f.generation<>p_generation or f.manifest<>m or m='[]' then return false; end if;
  if nullif(p_actor,'') is null or p_cancel is null then raise exception 'Invalid folder decision'; end if;
  if not p_cancel and (jsonb_typeof(p_names) is distinct from 'array' or jsonb_array_length(p_names)<>jsonb_array_length(m)) then
    raise exception 'Incomplete filename manifest';
  end if;
  for r in select a.* from public.frame_upload_approvals a join jsonb_array_elements(m) v on a.id=(v->>'id')::uuid order by a.id for update of a loop
    if not p_cancel then
      if (select count(*) from jsonb_array_elements(p_names) n where n->>'id'=r.id::text)<>1 then raise exception 'Filename manifest changed'; end if;
      select n->>'name' into chosen from jsonb_array_elements(p_names) n where n->>'id'=r.id::text;
      if not public.valid_frame_upload_batch_name(chosen,r.source_path) then raise exception 'Invalid filename'; end if;
      chosen_path := lower(normalize(regexp_replace(r.source_path,'[^/]+$','')||chosen));
      if chosen_path=any(targets) or exists (
        select 1 from public.frame_upload_approvals a join jsonb_array_elements(m) v on a.id=(v->>'id')::uuid
        where a.id<>r.id and lower(normalize(a.source_path))=chosen_path
      ) then raise exception 'Batch filename conflicts with another source or target'; end if;
      targets := array_append(targets,chosen_path);
      update public.frame_upload_approvals set folder_batch_name=true where id=r.id;
    else chosen:=''; end if;
    if not public.decide_frame_upload(r.id,p_workspace,p_actor,chosen,case when p_cancel then 'skip' else 'new' end) then
      raise exception 'Folder decision changed';
    end if;
  end loop;
  update public.frame_upload_folder_reviews set manifest='[]',generation=generation+1,notice_dirty=true,updated_at=now() where id=f.id;
  return true;
end $$;
