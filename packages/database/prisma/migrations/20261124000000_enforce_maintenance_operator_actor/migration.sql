-- Gate 15.6 Part B / M3 / Step 551.6
-- Enforce authenticated maintenance operator actor attribution.
-- Preserve existing function signatures, ownership and ACLs.
-- Preserve existing state-transition and audit semantics.
-- No role provisioning or table/schema-model changes.

BEGIN;
CREATE OR REPLACE FUNCTION api_maintenance.activate_api_maintenance(
  p_actor_id TEXT,
  p_reason TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_state public."ApiMaintenanceState";
  v_generation INTEGER;
  v_new_generation INTEGER;
  v_now TIMESTAMP(3);
BEGIN
  IF (p_actor_id COLLATE pg_catalog."C") IS DISTINCT FROM (session_user::TEXT COLLATE pg_catalog."C") THEN
    RAISE EXCEPTION
      'Maintenance operator identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_id IS NULL
     OR length(btrim(p_actor_id)) = 0
     OR p_reason IS NULL
     OR length(btrim(p_reason)) = 0
  THEN
    RAISE EXCEPTION 'Maintenance activation requires actor and reason';
  END IF;

  SELECT c."state", c."generation"
    INTO v_state, v_generation
  FROM public."ApiMaintenanceControl" AS c
  WHERE c."id" = 'singleton'
  FOR UPDATE;

  IF NOT FOUND OR v_state <> 'NORMAL' THEN
    RAISE EXCEPTION 'Maintenance activation unavailable';
  END IF;

  IF v_generation >= 2147483647 THEN
    RAISE EXCEPTION 'Maintenance generation exhausted';
  END IF;

  v_new_generation := v_generation + 1;
  v_now := clock_timestamp();

  UPDATE public."ApiMaintenanceControl"
  SET
    "state" = 'DRAINING',
    "generation" = v_new_generation,
    "activatedAt" = v_now,
    "activatedBy" = session_user::TEXT,
    "reason" = btrim(p_reason),
    "updatedAt" = v_now,
    "releasedAt" = NULL
  WHERE "id" = 'singleton';

  INSERT INTO public."ApiMaintenanceAudit" (
    "actorId",
    "action",
    "generation",
    "previousState",
    "resultingState",
    "sanitizedMetadata"
  )
  VALUES (
    session_user::TEXT,
    'ACTIVATE_DRAINING',
    v_new_generation,
    'NORMAL',
    'DRAINING',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_new_generation;
END;
$$;

CREATE OR REPLACE FUNCTION api_maintenance.abort_api_maintenance(
  p_actor_id TEXT,
  p_reason TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_state public."ApiMaintenanceState";
  v_generation INTEGER;
  v_now TIMESTAMP(3);
BEGIN
  IF (p_actor_id COLLATE pg_catalog."C") IS DISTINCT FROM (session_user::TEXT COLLATE pg_catalog."C") THEN
    RAISE EXCEPTION
      'Maintenance operator identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_id IS NULL
     OR length(btrim(p_actor_id)) = 0
     OR p_reason IS NULL
     OR length(btrim(p_reason)) = 0
  THEN
    RAISE EXCEPTION 'Maintenance abort requires actor and reason';
  END IF;

  SELECT c."state", c."generation"
    INTO v_state, v_generation
  FROM public."ApiMaintenanceControl" AS c
  WHERE c."id" = 'singleton'
  FOR UPDATE;

  IF NOT FOUND OR v_state <> 'DRAINING' THEN
    RAISE EXCEPTION 'Maintenance abort unavailable';
  END IF;

  v_now := clock_timestamp();

  UPDATE public."ApiMaintenanceControl"
  SET
    "state" = 'NORMAL',
    "updatedAt" = v_now,
    "releasedAt" = v_now
  WHERE "id" = 'singleton';

  INSERT INTO public."ApiMaintenanceAudit" (
    "actorId",
    "action",
    "generation",
    "previousState",
    "resultingState",
    "sanitizedMetadata"
  )
  VALUES (
    session_user::TEXT,
    'ABORT_DRAINING',
    v_generation,
    'DRAINING',
    'NORMAL',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_generation;
END;
$$;

CREATE OR REPLACE FUNCTION api_maintenance.release_api_maintenance(
  p_actor_id TEXT,
  p_reason TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_state public."ApiMaintenanceState";
  v_generation INTEGER;
  v_now TIMESTAMP(3);
BEGIN
  IF (p_actor_id COLLATE pg_catalog."C") IS DISTINCT FROM (session_user::TEXT COLLATE pg_catalog."C") THEN
    RAISE EXCEPTION
      'Maintenance operator identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_id IS NULL
     OR length(btrim(p_actor_id)) = 0
     OR p_reason IS NULL
     OR length(btrim(p_reason)) = 0
  THEN
    RAISE EXCEPTION 'Maintenance release requires actor and reason';
  END IF;

  SELECT c."state", c."generation"
    INTO v_state, v_generation
  FROM public."ApiMaintenanceControl" AS c
  WHERE c."id" = 'singleton'
  FOR UPDATE;

  IF NOT FOUND OR v_state <> 'QUIESCENT' THEN
    RAISE EXCEPTION 'Maintenance release unavailable';
  END IF;

  v_now := clock_timestamp();

  UPDATE public."ApiMaintenanceControl"
  SET
    "state" = 'NORMAL',
    "updatedAt" = v_now,
    "releasedAt" = v_now
  WHERE "id" = 'singleton';

  INSERT INTO public."ApiMaintenanceAudit" (
    "actorId",
    "action",
    "generation",
    "previousState",
    "resultingState",
    "sanitizedMetadata"
  )
  VALUES (
    session_user::TEXT,
    'RELEASE_QUIESCENT',
    v_generation,
    'QUIESCENT',
    'NORMAL',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_generation;
END;
$$;

COMMIT;
