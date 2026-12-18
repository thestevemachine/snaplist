-- Small account-scoped settings only. Photos and local drafts are not touched.
create table public.snaplist_shop_preferences (
 account_id uuid not null references auth.users(id) on delete cascade,
 seller_key text not null check (seller_key ~ '^[a-f0-9]{64}$'),
 document jsonb not null check (jsonb_typeof(document)='object' and document @> '{"version":1}'::jsonb and octet_length(document::text)<=65536),
 updated_at timestamptz not null default now(),
 primary key (account_id,seller_key)
);
alter table public.snaplist_shop_preferences enable row level security;
revoke all on public.snaplist_shop_preferences from public,anon,authenticated;
grant select,insert,update on public.snaplist_shop_preferences to service_role;
comment on table public.snaplist_shop_preferences is 'Private seller defaults accessed only by authenticated server handlers; no image data.';
