-- The progress overview never needs complete listing payloads or image backups.
create or replace function public.relister_job_summaries(p_account uuid)
returns table(document jsonb) language sql stable security invoker set search_path=public as $$
 select (j.document-'rows') || jsonb_build_object('rows',coalesce((
   select jsonb_agg((r-'backup'-'outgoing') || jsonb_build_object('history',coalesce((
     select jsonb_agg(jsonb_build_object('phase',h->'phase','at',h->'at'))
     from jsonb_array_elements(coalesce(r->'history','[]')) h
   ),'[]'::jsonb))) from jsonb_array_elements(j.document->'rows') r
 ),'[]'::jsonb)) from (
   select document from public.relister_jobs where account_id=p_account order by created_at desc limit 20
 ) j;
$$;
revoke all on function public.relister_job_summaries(uuid) from public,anon,authenticated;
grant execute on function public.relister_job_summaries(uuid) to service_role;
