-- Disposable signed-native fixture ONLY. PostgREST must verify the JWT
-- signature before invoking this no-argument guard as authenticated.
BEGIN;
DO $fixture_target$
DECLARE r pg_catalog.pg_roles;
BEGIN
  IF current_database() !~ '^pl_signed_fixture_[0-9a-f]{16}$'
     OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet THEN
    RAISE EXCEPTION 'synthetic fixture target required';
  END IF;
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'pl_fixture_checker';
  IF NOT FOUND OR r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolinherit
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid = r.oid) THEN
    RAISE EXCEPTION 'isolated checker role required';
  END IF;
  IF to_regclass('pl_fixture.settings') IS NULL OR to_regclass('pl_fixture.session_authority') IS NULL
     OR to_regclass('auth.sessions') IS NULL THEN
    RAISE EXCEPTION 'synthetic fixture dependencies missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'pl_fixture_issuer' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'isolated issuer role required';
  END IF;
END
$fixture_target$;

GRANT USAGE ON SCHEMA pl_fixture, auth TO pl_fixture_checker;
GRANT SELECT ON pl_fixture.settings, pl_fixture.session_authority, auth.sessions TO pl_fixture_checker;

-- The issuer can inspect only its own backend details. This no-argument
-- function exposes one boolean, not other sessions' activity or queries.
CREATE FUNCTION pl_fixture.keeper_active() RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $keeper$
  SELECT EXISTS (
    SELECT 1 FROM pl_fixture.settings s
    JOIN pg_catalog.pg_locks l ON l.pid = s.keeper_pid
    JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
    WHERE s.singleton IS TRUE AND a.usename = 'pl_fixture_issuer'
      AND a.datname = current_database() AND a.application_name = 'pl-fixture-issuer-keeper'
      AND a.backend_start = s.keeper_backend_start
      AND l.locktype = 'advisory' AND l.classid = 1347179334::oid AND l.objid = 0::oid
      AND l.objsubid = 2 AND l.mode = 'ExclusiveLock' AND l.granted IS TRUE
  )
$keeper$;
ALTER FUNCTION pl_fixture.keeper_active() OWNER TO pl_fixture_issuer;
REVOKE ALL ON FUNCTION pl_fixture.keeper_active() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION pl_fixture.keeper_active() TO pl_fixture_checker;

CREATE FUNCTION pl_fixture.authorize_request() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $guard$
DECLARE
  claims jsonb;
  expected_issuer text;
  settings_count bigint;
  v_subject uuid;
  v_session uuid;
  v_iat bigint;
  v_exp bigint;
  v_authority pl_fixture.session_authority%ROWTYPE;
  v_native_user uuid;
  now_epoch numeric := extract(epoch FROM clock_timestamp());
BEGIN
  IF current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END IF;
  BEGIN
    SELECT count(*), min(issuer) INTO settings_count, expected_issuer FROM pl_fixture.settings WHERE singleton IS TRUE;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END;
  IF settings_count <> 1 OR expected_issuer IS NULL OR expected_issuer !~ '^http://127[.]0[.]0[.]1:[0-9]{1,5}/auth/v1/simulated$' THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END IF;
  -- Shared try-lock avoids mistaking another denied request for the keeper.
  BEGIN
    IF pg_catalog.pg_try_advisory_xact_lock_shared(1347179334, 0)
       OR pl_fixture.keeper_active() IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END;
  BEGIN
    claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END;
  IF jsonb_typeof(claims) IS DISTINCT FROM 'object'
     OR claims->>'iss' IS DISTINCT FROM expected_issuer
     OR claims->>'aud' IS DISTINCT FROM 'authenticated'
     OR claims->>'role' IS DISTINCT FROM 'authenticated'
     OR claims->'fixture' IS DISTINCT FROM 'true'::jsonb
     OR jsonb_typeof(claims->'sub') IS DISTINCT FROM 'string'
     OR jsonb_typeof(claims->'session_id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(claims->'family_id') IS DISTINCT FROM 'string'
     OR (claims->>'sub') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     OR (claims->>'session_id') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     OR (claims->>'family_id') IS DISTINCT FROM (claims->>'session_id')
     OR jsonb_typeof(claims->'iat') IS DISTINCT FROM 'number'
     OR jsonb_typeof(claims->'exp') IS DISTINCT FROM 'number'
     OR (claims->>'iat') !~ '^[0-9]{1,12}$'
     OR (claims->>'exp') !~ '^[0-9]{1,12}$' THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END IF;
  v_iat := (claims->>'iat')::bigint;
  v_exp := (claims->>'exp')::bigint;
  IF v_iat > now_epoch + 30 OR v_exp <= now_epoch OR v_exp <= v_iat OR v_exp - v_iat > 3600 THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END IF;
  v_subject := (claims->>'sub')::uuid;
  v_session := (claims->>'session_id')::uuid;
  -- Advisory locks work in PostgREST's read-only STABLE RPC transactions.
  -- Issuer create/revoke takes the matching exclusive lock before any rows.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('pl-fixture-session:' || v_session::text, 0));
  now_epoch := extract(epoch FROM clock_timestamp());
  -- The keeper may have died while this request waited for the session lock.
  BEGIN
    IF pg_catalog.pg_try_advisory_xact_lock_shared(1347179334, 0)
       OR pl_fixture.keeper_active() IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END;
  IF v_exp <= now_epoch THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END IF;
  BEGIN
    SELECT * INTO v_authority FROM pl_fixture.session_authority WHERE session_id = v_session;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END;
  IF NOT FOUND OR v_authority.subject_id IS DISTINCT FROM v_subject
     OR v_authority.family_id IS DISTINCT FROM v_session OR v_authority.revoked_at IS NOT NULL
     OR v_authority.expires_at IS DISTINCT FROM to_timestamp(v_exp) THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END IF;
  BEGIN
    SELECT user_id INTO v_native_user FROM auth.sessions WHERE id = v_session;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'fixture authority unavailable' USING ERRCODE = 'PT503';
  END;
  IF NOT FOUND OR v_native_user IS DISTINCT FROM v_subject THEN
    RAISE EXCEPTION 'invalid session' USING ERRCODE = 'PT401';
  END IF;
END
$guard$;
ALTER FUNCTION pl_fixture.authorize_request() OWNER TO pl_fixture_checker;
REVOKE ALL ON FUNCTION pl_fixture.authorize_request() FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA pl_fixture TO authenticated;
GRANT EXECUTE ON FUNCTION pl_fixture.authorize_request() TO authenticated;
COMMIT;
