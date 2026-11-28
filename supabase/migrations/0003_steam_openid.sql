-- A browser-bound, single-use OpenID flow can span serverless instances.
create table public.steam_openid_links (
  privy_user_id text primary key references public.profiles (privy_user_id) on delete cascade,
  state text not null unique,
  return_to text not null,
  expires_at timestamptz not null
);

alter table public.steam_openid_links enable row level security;
revoke all on public.steam_openid_links from public, anon, authenticated;
grant select, insert, update, delete on public.steam_openid_links to service_role;

-- Consume the challenge and update its initiating profile in one transaction.
create function public.finish_steam_openid_link(p_state text, p_steam_id64 text)
returns text
language plpgsql
set search_path = ''
as $$
declare
  profile_id text;
begin
  delete from public.steam_openid_links
  where state = p_state and expires_at > now()
  returning privy_user_id into profile_id;

  if not found then
    return null;
  end if;

  begin
    update public.profiles
    set steam_id64 = p_steam_id64
    where privy_user_id = profile_id;
  exception
    when unique_violation then
      return 'taken';
  end;

  return 'linked';
end;
$$;

revoke execute on function public.finish_steam_openid_link(text, text) from public, anon, authenticated;
grant execute on function public.finish_steam_openid_link(text, text) to service_role;
