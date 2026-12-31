-- rebuild the merge guard + the write entry point
-- (live bs_apply had become a plain overwrite: every push replaced the whole row)

create or replace function public.bs_guard(p_old jsonb, p_new jsonb)
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v_uk text;
  v_admin boolean;
  v_now numeric := (extract(epoch from now()) * 1000)::numeric;
  v_old jsonb := coalesce(p_old, '{}'::jsonb);
  v_new jsonb := coalesce(p_new, '{}'::jsonb);
  o_users jsonb; n_users jsonb; o_posts jsonb; n_posts jsonb; o_meta jsonb; n_meta jsonb;
  v_users jsonb := '{}'::jsonb; v_posts jsonb := '[]'::jsonb; v_meta jsonb;
  k text; o jsonb; n jsonb; e jsonb; o_p jsonb; n_p jsonb;
  i_liked jsonb; i_saved jsonb; i_reported jsonb; i_comments jsonb;
  v_pname text; v_len int; v_cnt int;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_uk := v_uid::text;
  v_admin := coalesce(public.bs_is_admin(), false);

  if coalesce((v_old->'users'->v_uk->>'banned')::boolean, false) then
    raise exception 'ACCOUNT_SUSPENDED';
  end if;

  o_users := coalesce(v_old->'users', '{}'::jsonb);
  n_users := coalesce(v_new->'users', '{}'::jsonb);
  o_posts := coalesce(v_old->'posts', '[]'::jsonb);
  n_posts := coalesce(v_new->'posts', '[]'::jsonb);
  o_meta  := coalesce(v_old->'meta',  '{}'::jsonb);
  n_meta  := coalesce(v_new->'meta',  '{}'::jsonb);

  if jsonb_typeof(n_users) <> 'object' then raise exception 'BAD_SHAPE:users'; end if;
  if jsonb_typeof(n_posts) <> 'array'  then raise exception 'BAD_SHAPE:posts'; end if;
  if jsonb_typeof(n_meta)  <> 'object' then raise exception 'BAD_SHAPE:meta'; end if;
  if jsonb_array_length(n_posts) > 3000 then raise exception 'TOO_MANY_POSTS'; end if;

  -- ---------------- profiles ----------------
  for k in select v from jsonb_object_keys(o_users) as t(v)
           union
           select v from jsonb_object_keys(n_users) as t(v)
  loop
    o := o_users->k; n := n_users->k;

    if n is null then
      if v_admin then continue; end if;                     -- only moderation deletes people
      v_users := v_users || jsonb_build_object(k, o);
      continue;
    end if;
    if jsonb_typeof(n) <> 'object' then raise exception 'BAD_SHAPE:profile'; end if;
    if n ? 'pw' then raise exception 'PW_FIELD_FORBIDDEN'; end if;
    if (n->>'id') is distinct from k then raise exception 'BAD_PROFILE:id'; end if;

    if o is null then
      if k <> v_uk then raise exception 'NOT_ALLOWED: create a profile for somebody else'; end if;
      v_pname := btrim(coalesce(n->>'name', ''));
      if length(v_pname) < 1 or length(v_pname) > 24 or v_pname ~ '[[:cntrl:]]' then
        raise exception 'BAD_NAME';
      end if;
      if coalesce((n->>'banned')::boolean, false) then raise exception 'NOT_ALLOWED: banned'; end if;
    else
      if (n->>'created') is distinct from (o->>'created') then
        n := jsonb_set(n, '{created}', coalesce(o->'created', '0'::jsonb));
      end if;
      if k <> v_uk then
        if v_admin then
          -- moderation may edit anyone, but the identity columns stay put
          v_users := v_users || jsonb_build_object(k, n || jsonb_build_object(
            'id', k, 'created', coalesce(o->'created', '0'::jsonb)));
          continue;
        end if;
        -- everybody else: keep the stored profile untouched
        v_users := v_users || jsonb_build_object(k, o);
        continue;
      end if;
      if (n->>'banned') is distinct from (o->>'banned') then raise exception 'NOT_ALLOWED: banned'; end if;
      if (n->>'guest')  is distinct from (o->>'guest')  then
        n := jsonb_set(n, '{guest}', coalesce(o->'guest', 'false'::jsonb));
      end if;
      v_pname := btrim(coalesce(n->>'name', ''));
      if length(v_pname) < 1 or length(v_pname) > 24 or v_pname ~ '[[:cntrl:]]' then
        n := jsonb_set(n, '{name}', coalesce(o->'name', '"Anonymous"'::jsonb));
        v_pname := btrim(coalesce(n->>'name', 'Anonymous'));
      end if;
    end if;

    if n ? 'color' and (n->>'color') is not null and (n->>'color') !~ '^#[0-9a-fA-F]{3,8}$' then
      n := jsonb_set(n, '{color}', coalesce(o->'color', '"#8aa6bd"'::jsonb));
    end if;
    if n ? 'avatar' and (n->>'avatar') is not null then
      v_len := length(n->>'avatar');
      if v_len > 900000 then raise exception 'AVATAR_TOO_BIG'; end if;
      if (n->>'avatar') !~ '^(data:image/|https://)' then
        n := jsonb_set(n, '{avatar}', 'null'::jsonb);
      end if;
    end if;
    v_users := v_users || jsonb_build_object(k, n);
  end loop;

  -- ---------------- posts ----------------
  if (select count(*) from jsonb_array_elements(n_posts))
     <> (select count(distinct v->>'id') from jsonb_array_elements(n_posts) as t(v)) then
    raise exception 'DUP_POST_ID';
  end if;

  for n_p in select v from jsonb_array_elements(n_posts) as t(v) loop
    k := n_p->>'id';
    if k is null or k !~ '^[A-Za-z0-9_-]{1,40}$' then raise exception 'BAD_POST_ID'; end if;
    select v into o_p from jsonb_array_elements(o_posts) as t(v) where v->>'id' = k limit 1;
    i_liked    := coalesce(n_p->'likedBy',    '[]'::jsonb);
    i_saved    := coalesce(n_p->'savedBy',    '[]'::jsonb);
    i_reported := coalesce(n_p->'reportedBy', '[]'::jsonb);
    i_comments := coalesce(n_p->'comments',   '[]'::jsonb);

    if o_p is null then
      if coalesce(n_p->>'uid', '') <> v_uk then raise exception 'NOT_ALLOWED: post as another user'; end if;
      if coalesce(n_p->>'name', '') is distinct from coalesce(v_users->v_uk->>'name', n_p->>'name') then
        raise exception 'BAD_POST_NAME';
      end if;
      if length(coalesce(n_p->>'text', '')) > 2000 then raise exception 'POST_TEXT_TOO_LONG'; end if;
      if coalesce((n_p->>'likes')::int, 0) <> 0 then raise exception 'BAD_LIKE_COUNT'; end if;
      if jsonb_array_length(coalesce(n_p->'likedBy', '[]'::jsonb)) > 0 then raise exception 'BAD_SHAPE:likedBy'; end if;
      if jsonb_array_length(coalesce(n_p->'savedBy', '[]'::jsonb)) > 0 then raise exception 'BAD_SHAPE:savedBy'; end if;
      if jsonb_array_length(coalesce(n_p->'reportedBy', '[]'::jsonb)) > 0 then raise exception 'BAD_SHAPE:reportedBy'; end if;
      if jsonb_array_length(coalesce(n_p->'comments', '[]'::jsonb)) > 0 then raise exception 'BAD_SHAPE:comments'; end if;
      if coalesce((n_p->>'hidden')::boolean, false)    then raise exception 'ADMIN_ONLY:hidden'; end if;
      if coalesce((n_p->>'lockCom')::boolean, false)   then raise exception 'ADMIN_ONLY:lockCom'; end if;
      select count(*) into v_cnt from jsonb_array_elements(n_posts) as t(v)
        where v->>'uid' = v_uk and coalesce((v->>'t')::numeric, 0) > v_now - 10000;
      if v_cnt > 2 then raise exception 'POST_RATE_LIMIT'; end if;
    else
      if (n_p->>'uid') is distinct from (o_p->>'uid') then raise exception 'NOT_ALLOWED: post owner'; end if;
      if (n_p->>'id')  is distinct from (o_p->>'id')  then raise exception 'NOT_ALLOWED: post id'; end if;

      if coalesce(o_p->>'uid', '') <> v_uk and not v_admin then
        -- somebody else's balloon: start from the stored copy, take only my own reactions
        n_p := o_p;
      else
        -- my balloon (or moderation): text / media / look may change
        if not v_admin then
          if length(coalesce(n_p->>'text', '')) > 2000 then raise exception 'POST_TEXT_TOO_LONG'; end if;
          if (n_p->'hidden')    is distinct from (o_p->'hidden')    then
            n_p := jsonb_set(n_p, '{hidden}', coalesce(o_p->'hidden', 'false'::jsonb));
          end if;
          if (n_p->'hiddenWhy') is distinct from (o_p->'hiddenWhy') then
            n_p := jsonb_set(n_p, '{hiddenWhy}', coalesce(o_p->'hiddenWhy', 'null'::jsonb));
          end if;
          if (n_p->'lockCom')   is distinct from (o_p->'lockCom')   then
            n_p := jsonb_set(n_p, '{lockCom}', coalesce(o_p->'lockCom', 'false'::jsonb));
          end if;
        end if;
        if n_p ? 'color'  and (n_p->>'color')  !~ '^#[0-9a-fA-F]{3,8}$' then raise exception 'BAD_COLOR'; end if;
        if n_p ? 'color2' and (n_p->>'color2') is not null and (n_p->>'color2') !~ '^#[0-9a-fA-F]{3,8}$' then
          raise exception 'BAD_COLOR';
        end if;
        if n_p ? 'shape'  and (n_p->>'shape')  !~ '^[a-z-]{1,20}$' then raise exception 'BAD_SHAPE:balloon'; end if;
        if n_p ? 'finish' and (n_p->>'finish') !~ '^[a-z]{1,12}$' then raise exception 'BAD_FINISH'; end if;
        if jsonb_typeof(coalesce(n_p->'photos', '[]'::jsonb)) <> 'array' then raise exception 'BAD_SHAPE:photos'; end if;
        if jsonb_array_length(coalesce(n_p->'photos', '[]'::jsonb)) > 5 then raise exception 'TOO_MANY_PHOTOS'; end if;
        for e in select v from jsonb_array_elements(coalesce(n_p->'photos', '[]'::jsonb)) as t(v) loop
          if jsonb_typeof(e) <> 'string' then raise exception 'BAD_PHOTO'; end if;
          if length(e#>>'{}') > 2000000 then raise exception 'PHOTO_TOO_BIG'; end if;
          if (e#>>'{}') !~ '^(data:image/|https://)' then raise exception 'BAD_PHOTO'; end if;
        end loop;
        if n_p ? 'doodle' and (n_p->>'doodle') is not null then
          v_len := length(n_p->>'doodle');
          if v_len > 2000000 then raise exception 'DOODLE_TOO_BIG'; end if;
          if (n_p->>'doodle') !~ '^(data:image/|https://)' then raise exception 'BAD_DOODLE'; end if;
        end if;
      end if;
    end if;

    -- hearts / saves / reports / comments: always a server-side merge
    n_p := n_p || jsonb_build_object(
      'likedBy', public.bs_set_merge(coalesce(o_p->'likedBy', '[]'::jsonb), i_liked, v_uk),
      'likes', greatest(0, coalesce((coalesce(o_p, n_p)->>'likes')::int, 0)
        + (case when i_liked ? v_uk then 1 else 0 end)
        - (case when coalesce(o_p->'likedBy', '[]'::jsonb) ? v_uk then 1 else 0 end)),
      'savedBy', public.bs_set_merge(coalesce(o_p->'savedBy', '[]'::jsonb), i_saved, v_uk),
      'reportedBy', public.bs_set_merge(coalesce(o_p->'reportedBy', '[]'::jsonb), i_reported, v_uk),
      'comments', public.bs_comments_merge(coalesce(o_p->'comments', '[]'::jsonb), i_comments,
                                           v_uid, v_admin,
                                           coalesce(o_p->>'lockCom', 'false') in ('true', '1'))
    );
    v_posts := v_posts || jsonb_build_array(n_p);
  end loop;

  -- balloons missing from the payload: kept unless their author (or an admin) pulled them
  for o_p in select v from jsonb_array_elements(o_posts) as t(v) loop
    k := o_p->>'id';
    if not exists (select 1 from jsonb_array_elements(n_posts) as t(v) where v->>'id' = k) then
      -- a balloon the payload does not mention only dies when it carries a
      -- tombstone (meta.removed). Otherwise a console or a stale device that
      -- sends a shorter array would silently wipe the sky.
      if coalesce((coalesce(n_meta->'removed', o_meta->'removed', '{}'::jsonb)->>k)::numeric, 0)
         > coalesce((o_p->>'t')::numeric, 0) then
        continue;
      end if;
      v_posts := v_posts || jsonb_build_array(o_p);
    end if;
  end loop;

  -- ---------------- meta ----------------
  v_meta := n_meta;
  for k in select v from jsonb_object_keys(o_meta) as t(v)
           union
           select v from jsonb_object_keys(n_meta) as t(v)
  loop
    o := o_meta->k; n := n_meta->k;
    if o is not distinct from n then continue; end if;
    if k = 'pokes' then
      v_meta := v_meta || jsonb_build_object('pokes',
        public.bs_pokes_merge(o, n, v_uk, v_admin));
    elsif k = 'reports' then
      v_meta := v_meta || jsonb_build_object('reports',
        public.bs_reports_merge(o, n, v_uk, v_admin));
    elsif k in ('rev', 'updated', 'presence', 'seq') then
      continue;                                -- device chatter / clocks
    elsif not v_admin then
      -- moderation state (hidden, removed, announcements, ban words, audit ...)
      if o is null then v_meta := v_meta - k;
      else v_meta := v_meta || jsonb_build_object(k, o); end if;
    end if;
  end loop;

  /* auto-hide is decided by the server, not by the reporter's browser:
     once enough reports sit on a balloon it leaves the sky for every device.
     A balloon the admin already re-showed keeps its newer 'shown' stamp, and an
     entry that is already hidden is never re-stamped. */
  if coalesce((v_meta->>'autoHideN')::int, 3) > 0 then
    v_meta := jsonb_set(v_meta, '{hidden}', coalesce(v_meta->'hidden', '{}'::jsonb) || (
      with pend as (
        select r->>'post' as pid, count(*) as cnt
          from jsonb_array_elements(coalesce(v_meta->'reports', '[]'::jsonb)) r
         where (coalesce(r->>'status', '') like 'Pending%' or coalesce(r->>'status', '') = 'open')
           and coalesce(r->>'post', '') <> ''
         group by 1
      )
      select coalesce(jsonb_object_agg(pid, to_jsonb(v_now::bigint)), '{}'::jsonb)
        from pend
       where cnt >= coalesce((v_meta->>'autoHideN')::int, 3)
         and not (coalesce(v_meta->'hidden', '{}'::jsonb) ? pid
                  and coalesce((v_meta->'hidden'->>pid)::numeric, 0)
                      >= coalesce((v_meta->'shown'->>pid)::numeric, 0))
    ));
  end if;

  if v_meta ? 'presence' and jsonb_typeof(v_meta->'presence') = 'object' then
    if (select count(*) from jsonb_object_keys(v_meta->'presence')) > 500 then
      v_meta := jsonb_set(v_meta, '{presence}', '{}'::jsonb);
    end if;
  end if;

  return v_new || jsonb_build_object(
    'users', v_users, 'posts', v_posts, 'meta', v_meta,
    'rev', to_jsonb(v_now::bigint));
end $$;

create or replace function public.bs_apply(
  p_row  text default 'main',
  p_data jsonb default '{}'::jsonb,
  p_rev  bigint default null)
returns jsonb language plpgsql security definer set search_path = public, auth as $$
declare
  v_uid uuid := auth.uid();
  v_admin boolean;
  v_cur record;
  v_data jsonb;
  v_rev bigint;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  if p_row !~ '^[a-z0-9_-]{1,24}$' then raise exception 'BAD_ROW'; end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then raise exception 'BAD_PAYLOAD'; end if;
  v_admin := coalesce(public.bs_is_admin(), false);

  select * into v_cur from public.bs_state where id = p_row;

  if not found then
    if not v_admin then raise exception 'ROW_MISSING'; end if;
    insert into public.bs_state(id, data, rev)
      values (p_row, p_data, greatest(coalesce(p_rev, 0), (extract(epoch from now()) * 1000)::bigint))
      returning rev into v_rev;
    return jsonb_build_object('ok', true, 'rev', v_rev, 'created', true);
  end if;

  v_data := public.bs_guard(coalesce(v_cur.data, '{}'::jsonb), p_data);

  if pg_column_size(v_data) > 8 * 1024 * 1024 then raise exception 'ROW_TOO_BIG'; end if;

  -- optimistic concurrency: a stale writer gets the live row back and rebases
  if p_rev is not null and p_rev <> v_cur.rev and not v_admin then
    return jsonb_build_object('ok', false, 'reason', 'stale', 'rev', v_cur.rev, 'data', v_cur.data);
  end if;

  v_rev := greatest((extract(epoch from now()) * 1000)::bigint, v_cur.rev + 1);
  update public.bs_state set data = v_data, rev = v_rev where id = p_row;
  return jsonb_build_object('ok', true, 'rev', v_rev);
end $$;

grant execute on function public.bs_guard(jsonb, jsonb) to authenticated;
grant execute on function public.bs_apply(text, jsonb, bigint) to authenticated;

-- end
