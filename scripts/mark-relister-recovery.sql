-- One-time data repair: keep unresolved legacy transitions visible and paused.
-- No eBay mutations, no authorization changes, no automatic wake-up.
-- Verified lineage excludes articles already completed in another job.
with source as (
  select j.id,j.revision,r,ordinality,
    (r->>'phase'='review' and coalesce(r->>'newId','')='' and
      exists(select 1 from jsonb_array_elements(coalesce(r->'history','[]')) h
        where h->>'phase' in ('end_requested','ended','create_requested','created')) and
      not exists(select 1 from public.relister_lineage l where l.account_id=j.account_id
        and l.seller=j.seller and l.old_id=r->'listing'->>'id')) as critical
  from public.relister_jobs j cross join lateral jsonb_array_elements(j.document->'rows') with ordinality as entries(r,ordinality)
  where j.document->>'mode'='live'
), rebuilt as (
  select id,revision,bool_or(critical) as critical,
    jsonb_agg(case when critical then jsonb_set(r,'{recoveryRequired}','true'::jsonb) else r end order by ordinality) as rows
  from source group by id,revision
)
update public.relister_jobs j
set document=jsonb_set(jsonb_set(jsonb_set(j.document,'{rows}',rebuilt.rows),'{recoveryRequired}','true'::jsonb),'{paused}','true'::jsonb),
    revision=j.revision+1,updated_at=now()
from rebuilt where j.id=rebuilt.id and j.revision=rebuilt.revision and rebuilt.critical
  and not (j.document @> '{"recoveryRequired":true,"paused":true}'::jsonb)
returning j.id;
