-- Compare immutable row snapshots once, rather than rescanning the full JSON per row.
create or replace function public.relister_save(p_job uuid,p_account uuid,p_document jsonb)
returns void language plpgsql security invoker set search_path=public as $$
declare original jsonb; old_snapshot jsonb; new_snapshot jsonb;
begin
 select document into original from relister_jobs where id=p_job and account_id=p_account for update;
 if original is null then raise exception 'job unavailable';end if;
 if p_document->>'account' is distinct from original->>'account'
 or p_document->>'seller' is distinct from original->>'seller'
 or p_document->>'mode' is distinct from original->>'mode' then raise exception 'immutable job identity';end if;
 if jsonb_typeof(p_document->'rows') is distinct from 'array' then raise exception 'immutable price snapshot';end if;
 select jsonb_agg(jsonb_build_array(r->'id',r->'originalCents',r->'targetCents',r->'percent',r->'uuid',r->'listing'->'id') order by r->>'id')
 into old_snapshot from jsonb_array_elements(original->'rows') r;
 select jsonb_agg(jsonb_build_array(r->'id',r->'originalCents',r->'targetCents',r->'percent',r->'uuid',r->'listing'->'id') order by r->>'id')
 into new_snapshot from jsonb_array_elements(p_document->'rows') r;
 if old_snapshot is distinct from new_snapshot then raise exception 'immutable price snapshot';end if;
 update relister_jobs set
 document=p_document||jsonb_build_object('paused',document->'paused','confirmed',document->'confirmed'),
 pending=exists(select 1 from jsonb_array_elements(p_document->'rows') r
 where r->>'phase' not in ('completed','review','skipped') and not (p_document->>'mode'='dry-run' and r->>'phase'='ready')),
 updated_at=now(),revision=revision+1 where id=p_job and account_id=p_account;
end $$;
revoke all on function public.relister_save(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.relister_save(uuid,uuid,jsonb) to service_role;
