-- الجداول اللي البوت بيستخدمها. السيرفر بينشئها لوحده عند أول تشغيل،
-- فمش لازم تشغلها يدوي، بس دي نسخة لو حبيت تعملها بنفسك من psql.
--
-- كل جدول فيه session_number: يعني بيانات كل رقم واتساب منفصلة عن التانية.

-- جلسة كل رقم: التوكن بتاع صاحبها (مشفر)، وحالته وعداداته.
create table if not exists public.bot_sessions (
  number        text primary key,
  token_hash    text,
  created_at    timestamptz not null default now(),
  paired_at     timestamptz,
  last_seen_at  timestamptz not null default now(),
  message_count integer not null default 0,
  sticker_count integer not null default 0,
  blocked       boolean not null default false
);

create index if not exists bot_sessions_token_idx on public.bot_sessions (token_hash);

-- مفاتيح واتساب بتاعة كل جلسة (creds + Signal keys).
create table if not exists public.bot_session_creds (
  session_number text not null,
  id             text not null,
  data           jsonb not null,
  updated_at     timestamptz not null default now(),
  primary key (session_number, id)
);

create table if not exists public.bot_session_keys (
  session_number text not null,
  type           text not null,
  id             text not null,
  value          jsonb,
  updated_at     timestamptz not null default now(),
  primary key (session_number, type, id)
);

-- الأرقام اللي كلمت كل جلسة. بتتسجل لوحدها أول مرة.
create table if not exists public.bot_session_users (
  session_number text not null,
  number         text not null,
  first_seen     timestamptz not null default now(),
  last_seen      timestamptz not null default now(),
  message_count  integer not null default 0,
  blocked        boolean not null default false,
  primary key (session_number, number)
);

create index if not exists bot_session_users_last_seen_idx
  on public.bot_session_users (session_number, last_seen desc);

-- سجل أحداث لكل جلسة (اتربطت، اتفصلت، بعتت ستيكر...). بيتشال بعد 30 يوم.
create table if not exists public.bot_session_events (
  id             bigserial primary key,
  session_number text not null,
  ts             timestamptz not null default now(),
  kind           text not null,
  message        text,
  data           jsonb
);

create index if not exists bot_session_events_ts_idx
  on public.bot_session_events (session_number, ts desc);
