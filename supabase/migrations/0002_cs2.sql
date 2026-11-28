-- Off-chain CS2 data. Privy sessions are verified by the Next.js API,
-- which checks order participants on-chain before using the service role.
alter table public.profiles
  add column steam_id64 text unique;

alter table public.listings
  add column category text not null default 'physical' check (category in ('physical', 'cs2')),
  add column cs2_item jsonb,
  drop constraint listings_photo_paths_check,
  add constraint listings_photo_paths_check check (
    (array_ndims(photo_paths) = 1 and cardinality(photo_paths) between 1 and 3)
    or (category = 'cs2' and cardinality(photo_paths) = 0)
  );

-- Only trade metadata lives here. Listings identify orders and the program
-- remains the source of truth for state and participants.
create table public.orders (
  order_pda text primary key references public.listings (order_pda),
  buyer_trade_url text,
  trade_offer_id text
);

create table public.inventory_snapshots (
  id uuid primary key default gen_random_uuid(),
  order_pda text not null references public.listings (order_pda),
  side text not null check (side in ('seller', 'buyer')),
  steam_id64 text not null,
  taken_at timestamptz not null default now(),
  status text not null check (status in ('present', 'absent', 'private', 'error')),
  matched_asset jsonb,
  raw_hash text check (raw_hash ~ '^[0-9a-f]{64}$')
);

create index inventory_snapshots_order_pda_taken_at_idx
  on public.inventory_snapshots (order_pda, taken_at desc);

alter table public.orders enable row level security;
alter table public.inventory_snapshots enable row level security;

-- As with shipping_info, access goes through the authorized API routes.
revoke all on public.orders, public.inventory_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.orders, public.inventory_snapshots to service_role;
