-- ======================================================================
-- テンシで英単語：後継サイトへの引き継ぎ（Supabase 中継）
--
-- 使い方：Supabase の SQL Editor に丸ごと貼って Run。何度実行しても安全。
--         final.sql の後に実行する（既存の表・関数には触らない）。
--
-- 仕組み：
--   1. 旧サイト（端末）が、端末内の学習記録をまるごと create_handoff で預ける
--      → 引き継ぎコード（例：K7QM-2XRP-H9TD）が返る
--   2. 後継サイトがそのコードで claim_handoff を呼ぶ → 預けた記録がそのまま返る
--   ・コードは12文字（60ビット）のランダム。推測では当たらない
--   ・有効期限内なら何度でも受け取れる（取り込みに失敗してもやり直せる）
--   ・同じ端末が再発行すると、前のコードは消えて新しいコードになる（常に最新の1つ）
--   ・期限切れの行は、誰かが create_handoff を呼んだときに掃除される
-- ======================================================================

create table if not exists public.handoffs (
  code            text primary key check (code ~ '^[A-Z2-9]{12}$'),
  user_id         uuid not null references auth.users(id) on delete cascade,
  payload         text not null,                       -- 学習記録（JSON、または gzip→base64）
  enc             text not null check (enc in ('json', 'gzip-b64')),
  sha256          text not null check (sha256 ~ '^[0-9a-f]{64}$'),  -- 圧縮前JSONのSHA-256（受け取り側で照合）
  summary         jsonb not null default '{}',          -- 件数など（受け取り側の確認表示用）
  bytes           integer not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  claims          integer not null default 0,           -- 受け取られた回数
  last_claimed_at timestamptz
);
create index if not exists handoffs_user_idx    on public.handoffs (user_id);
create index if not exists handoffs_expires_idx on public.handoffs (expires_at);

alter table public.handoffs enable row level security;
revoke all on public.handoffs from anon, authenticated, public;   -- 読み書きは下のRPCだけ


-- ============ 預ける（旧サイトの端末から。匿名ログイン済みのユーザーだけ） ============
create or replace function public.create_handoff(
  p_payload text,
  p_enc     text,
  p_sha256  text,
  p_summary jsonb default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  uid      uuid := auth.uid();
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   -- 32文字（I O 0 1 は紛らわしいので除外）
  b        bytea;
  v_code   text;
  i        int;
  v_exp    timestamptz := now() + interval '90 days';               -- 有効期限（必要なら変更）
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if p_enc not in ('json', 'gzip-b64') then raise exception 'invalid enc' using errcode = '22023'; end if;
  if p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$' then raise exception 'invalid sha256' using errcode = '22023'; end if;
  if p_payload is null or length(p_payload) = 0 then raise exception 'empty payload' using errcode = '22023'; end if;
  if octet_length(p_payload) > 40 * 1024 * 1024 then raise exception 'payload too large' using errcode = '54000'; end if;
  if jsonb_typeof(coalesce(p_summary, '{}')) <> 'object' then raise exception 'invalid summary' using errcode = '22023'; end if;

  delete from public.handoffs where expires_at < now();   -- 期限切れの掃除
  delete from public.handoffs where user_id = uid;        -- この端末の前のコードは無効にする

  loop
    b := uuid_send(gen_random_uuid());                    -- 暗号学的乱数（pgcrypto 不要）
    v_code := '';
    for i in 0..11 loop
      v_code := v_code || substr(alphabet, (get_byte(b, i) % 32) + 1, 1);
    end loop;
    begin
      insert into public.handoffs (code, user_id, payload, enc, sha256, summary, bytes, expires_at)
      values (v_code, uid, p_payload, p_enc, p_sha256, coalesce(p_summary, '{}'), octet_length(p_payload), v_exp);
      exit;
    exception when unique_violation then
      continue;   -- まず起きないが、重なったら作り直す
    end;
  end loop;

  return jsonb_build_object('code', v_code, 'expires_at', v_exp);
end $$;


-- ============ 受け取る（後継サイトから。ログイン不要、コードを知っている人だけ） ============
create or replace function public.claim_handoff(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));   -- ハイフン・空白は無視
  r public.handoffs%rowtype;
begin
  if c !~ '^[A-Z2-9]{12}$' then raise exception 'invalid code' using errcode = '22023'; end if;

  update public.handoffs
     set claims = claims + 1, last_claimed_at = now()
   where code = c and expires_at >= now()
  returning * into r;

  if not found then raise exception 'handoff not found or expired' using errcode = 'P0002'; end if;

  return jsonb_build_object(
    'code',       r.code,
    'payload',    r.payload,
    'enc',        r.enc,
    'sha256',     r.sha256,
    'summary',    r.summary,
    'bytes',      r.bytes,
    'created_at', r.created_at,
    'expires_at', r.expires_at
  );
end $$;


-- ============ 実行権限 ============
revoke all on function public.create_handoff(text, text, text, jsonb) from public, anon;
grant execute on function public.create_handoff(text, text, text, jsonb) to authenticated;

revoke all on function public.claim_handoff(text) from public;
grant execute on function public.claim_handoff(text) to anon, authenticated;


-- ============ 確認（読み取りだけ） ============
-- 預けられている件数と容量
select count(*) as handoffs, coalesce(sum(bytes), 0) as total_bytes, sum(claims) as total_claims
  from public.handoffs;
