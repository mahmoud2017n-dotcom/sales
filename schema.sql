-- ============================================================
-- Sales — قاعدة البيانات
-- شغّل الملف كله مرة واحدة في Supabase: SQL Editor ثم Run
-- ============================================================
create extension if not exists pgcrypto with schema extensions;

-- 1) بيانات التطبيق: كل سجل (صنف، عميل، فاتورة...) صف مستقل لكل مستخدم
create table if not exists public.records (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  coll text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, coll, id)
);
create index if not exists records_updated_idx on public.records (user_id, updated_at);

create or replace function public.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before insert or update on public.records
for each row execute function public.touch_updated_at();

-- 2) المستخدمين والصلاحيات
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null,
  full_name text,
  phone text,
  role text not null default 'rep' check (role in ('admin','rep')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from profiles where id = auth.uid() and role = 'admin' and active)
$$;
create or replace function public.is_active() returns boolean
language sql stable security definer set search_path = public as $$
  select exists(select 1 from profiles where id = auth.uid() and active)
$$;

-- 3) قواعد الوصول: المندوب يرى بياناته فقط، والأدمن يرى ويعدّل الكل
alter table public.records enable row level security;
alter table public.profiles enable row level security;

drop policy if exists "own rows" on public.records;
drop policy if exists "records access" on public.records;
create policy "records access" on public.records for all
  using ((user_id = auth.uid() and public.is_active()) or public.is_admin())
  with check ((user_id = auth.uid() and public.is_active()) or public.is_admin());

drop policy if exists "profiles read" on public.profiles;
create policy "profiles read" on public.profiles for select
  using (id = auth.uid() or public.is_admin());
drop policy if exists "profiles admin update" on public.profiles;
create policy "profiles admin update" on public.profiles for update
  using (public.is_admin()) with check (public.is_admin());

-- 4) إنشاء مستخدم دخول (داخلي، لا يُستدعى من التطبيق مباشرة)
create or replace function public._create_auth_user(p_username text, p_password text)
returns uuid language plpgsql security definer set search_path = public, auth, extensions as $$
declare
  new_id uuid := gen_random_uuid();
  em text := lower(p_username) || '@sales.local';
begin
  if p_username !~ '^[a-zA-Z0-9_.]{3,30}$' then
    raise exception 'اسم المستخدم: من 3 إلى 30 حرفاً إنجليزياً أو أرقاماً بدون مسافات';
  end if;
  if length(p_password) < 6 then raise exception 'كلمة المرور 6 أحرف على الأقل'; end if;
  if exists(select 1 from auth.users where email = em) then raise exception 'اسم المستخدم مستخدم من قبل'; end if;
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, email_change, email_change_token_new, recovery_token)
  values ('00000000-0000-0000-0000-000000000000', new_id, 'authenticated', 'authenticated', em,
    crypt(p_password, gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');
  insert into auth.identities (id, user_id, provider_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
  values (gen_random_uuid(), new_id, new_id::text,
    jsonb_build_object('sub', new_id::text, 'email', em, 'email_verified', true),
    'email', now(), now(), now());
  return new_id;
end $$;
revoke all on function public._create_auth_user(text, text) from public, anon, authenticated;

-- 5) دوال الأدمن (يستدعيها التطبيق)
create or replace function public.admin_create_user(p_username text, p_password text, p_name text, p_phone text, p_role text default 'rep')
returns uuid language plpgsql security definer set search_path = public as $$
declare new_id uuid;
begin
  if not public.is_admin() then raise exception 'هذه العملية للأدمن فقط'; end if;
  new_id := public._create_auth_user(p_username, p_password);
  insert into profiles (id, username, full_name, phone, role)
  values (new_id, lower(p_username), p_name, p_phone, case when p_role = 'admin' then 'admin' else 'rep' end);
  return new_id;
end $$;
grant execute on function public.admin_create_user(text, text, text, text, text) to authenticated;

create or replace function public.admin_set_password(p_user uuid, p_password text)
returns void language plpgsql security definer set search_path = public, auth, extensions as $$
begin
  if not public.is_admin() then raise exception 'هذه العملية للأدمن فقط'; end if;
  if length(p_password) < 6 then raise exception 'كلمة المرور 6 أحرف على الأقل'; end if;
  update auth.users set encrypted_password = crypt(p_password, gen_salt('bf')), updated_at = now() where id = p_user;
end $$;
grant execute on function public.admin_set_password(uuid, text) to authenticated;

-- 6) إنشاء أول أدمن (يعمل مرة واحدة فقط، من SQL Editor)
create or replace function public.bootstrap_admin(p_username text, p_password text, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare new_id uuid;
begin
  if exists(select 1 from profiles where role = 'admin') then raise exception 'يوجد أدمن بالفعل'; end if;
  new_id := public._create_auth_user(p_username, p_password);
  insert into profiles (id, username, full_name, role) values (new_id, lower(p_username), p_name, 'admin');
  return new_id;
end $$;
revoke all on function public.bootstrap_admin(text, text, text) from public, anon, authenticated;

-- ============================================================
-- بعد تشغيل ما سبق، شغّل هذا السطر وحده بعد تغيير البيانات:
-- select public.bootstrap_admin('admin', 'كلمة-مرور-قوية', 'اسم الأدمن');
-- ============================================================
