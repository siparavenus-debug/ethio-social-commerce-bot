BEGIN;

-- Gate 15.6 Part B - M1 maintenance foundation
-- Local preparation only. Not approved for production execution.

CREATE TYPE "ApiMaintenanceState" AS ENUM ('NORMAL', 'DRAINING', 'QUIESCENT');

CREATE TYPE "ApiMaintenanceAdmissionStatus" AS ENUM ('ACTIVE', 'COMPLETED', 'REVIEW_REQUIRED');

CREATE TYPE "ApiMaintenanceVerificationStatus" AS ENUM ('ISSUED', 'CONSUMED', 'REVOKED', 'EXPIRED');

CREATE TABLE "ApiMaintenanceControl" (
    "id" TEXT NOT NULL,
    "state" "ApiMaintenanceState" NOT NULL DEFAULT 'NORMAL',
    "generation" INTEGER NOT NULL DEFAULT 0,
    "activatedAt" TIMESTAMP(3),
    "activatedBy" TEXT,
    "reason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "ApiMaintenanceControl_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ApiMaintenanceAdmission" (
    "id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "instanceId" TEXT NOT NULL,
    "capabilityHash" TEXT NOT NULL,
    "status" "ApiMaintenanceAdmissionStatus" NOT NULL DEFAULT 'ACTIVE',
    "admittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastHeartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),
    "requestCategory" TEXT NOT NULL,

    CONSTRAINT "ApiMaintenanceAdmission_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ApiMaintenanceVerification" (
    "id" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "status" "ApiMaintenanceVerificationStatus" NOT NULL DEFAULT 'ISSUED',
    "verifiedBy" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "evidenceDigest" TEXT NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedBy" TEXT,
    "revocationReason" TEXT,

    CONSTRAINT "ApiMaintenanceVerification_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ApiMaintenanceAdmission_status_generation_idx" ON "ApiMaintenanceAdmission"("status", "generation");

CREATE INDEX "ApiMaintenanceAdmission_instanceId_status_idx" ON "ApiMaintenanceAdmission"("instanceId", "status");

CREATE INDEX "ApiMaintenanceAdmission_generation_admittedAt_idx" ON "ApiMaintenanceAdmission"("generation", "admittedAt");

CREATE INDEX "ApiMaintenanceVerification_generation_status_idx" ON "ApiMaintenanceVerification"("generation", "status");

CREATE INDEX "ApiMaintenanceVerification_status_expiresAt_idx" ON "ApiMaintenanceVerification"("status", "expiresAt");

-- M1.3: Maintenance consistency constraints

ALTER TABLE "ApiMaintenanceControl"
  ADD CONSTRAINT "ApiMaintenanceControl_singleton_check"
  CHECK ("id" = 'singleton'),
  ADD CONSTRAINT "ApiMaintenanceControl_generation_check"
  CHECK ("generation" >= 0);

ALTER TABLE "ApiMaintenanceAdmission"
  ADD CONSTRAINT "ApiMaintenanceAdmission_generation_check"
  CHECK ("generation" >= 0),
  ADD CONSTRAINT "ApiMaintenanceAdmission_lifetime_check"
  CHECK ("expiresAt" > "admittedAt"),
  ADD CONSTRAINT "ApiMaintenanceAdmission_heartbeat_check"
  CHECK ("lastHeartbeatAt" >= "admittedAt"),
  ADD CONSTRAINT "ApiMaintenanceAdmission_completion_check"
  CHECK (
    ("status" = 'COMPLETED' AND "completedAt" IS NOT NULL)
    OR
    ("status" <> 'COMPLETED' AND "completedAt" IS NULL)
  );

ALTER TABLE "ApiMaintenanceVerification"
  ADD CONSTRAINT "ApiMaintenanceVerification_generation_check"
  CHECK ("generation" >= 0),
  ADD CONSTRAINT "ApiMaintenanceVerification_evidence_digest_check"
  CHECK ("evidenceDigest" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "ApiMaintenanceVerification_lifetime_check"
  CHECK (
    "expiresAt" > "verifiedAt"
    AND "expiresAt" <= "verifiedAt" + INTERVAL '60 seconds'
  ),
  ADD CONSTRAINT "ApiMaintenanceVerification_status_check"
  CHECK (
    (
      "status" = 'ISSUED'
      AND "consumedAt" IS NULL
      AND "revokedAt" IS NULL
    )
    OR
    (
      "status" = 'CONSUMED'
      AND "consumedAt" IS NOT NULL
      AND "revokedAt" IS NULL
    )
    OR
    (
      "status" = 'REVOKED'
      AND "revokedAt" IS NOT NULL
      AND "consumedAt" IS NULL
    )
    OR
    (
      "status" = 'EXPIRED'
      AND "consumedAt" IS NULL
      AND "revokedAt" IS NULL
    )
  );
-- M1.3: Maintenance audit table
-- SQL-managed: no Prisma model.
-- Direct application writes will be restricted by later grants.

CREATE TABLE "ApiMaintenanceAudit" (
    "id" BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "previousState" "ApiMaintenanceState",
    "resultingState" "ApiMaintenanceState",
    "sanitizedMetadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiMaintenanceAudit_generation_check"
      CHECK ("generation" >= 0),

    CONSTRAINT "ApiMaintenanceAudit_actor_check"
      CHECK (length(btrim("actorId")) > 0),

    CONSTRAINT "ApiMaintenanceAudit_action_check"
      CHECK (length(btrim("action")) > 0)
);

CREATE INDEX "ApiMaintenanceAudit_generation_createdAt_idx"
  ON "ApiMaintenanceAudit"("generation", "createdAt");

CREATE INDEX "ApiMaintenanceAudit_action_createdAt_idx"
  ON "ApiMaintenanceAudit"("action", "createdAt");
  

-- M1.3: Dedicated privileged-function schema
-- Requires prior maintenance role bootstrap.

-- M1.3-D: Initialize the maintenance control singleton.
-- A missing singleton must never be interpreted as NORMAL.

INSERT INTO public."ApiMaintenanceControl" (
  "id",
  "state",
  "generation",
  "updatedAt"
)
VALUES (
  'singleton',
  'NORMAL',
  0,
  clock_timestamp()
);

CREATE SCHEMA api_maintenance;

REVOKE ALL ON SCHEMA api_maintenance FROM PUBLIC;

-- Permit the permanent owner to install pgcrypto and
-- receive subsequent function ownership transfers.
GRANT USAGE, CREATE ON SCHEMA api_maintenance
  TO api_maintenance_owner;

-- M1 cryptographic dependency.
-- The administrator must temporarily grant database
-- CREATE to api_maintenance_owner before execution.
-- Production execution remains on HOLD.
SET ROLE api_maintenance_owner;

CREATE EXTENSION IF NOT EXISTS pgcrypto
  WITH SCHEMA api_maintenance;

RESET ROLE;

GRANT USAGE ON SCHEMA api_maintenance
  TO api_maintenance_runtime,
     api_maintenance_operator;

-- M1.3-A: Admission privilege prerequisites
-- Requires prior creation of api_maintenance_owner.
-- The owner is a NOLOGIN role.
-- Do not grant direct maintenance-table access to runtime roles.

GRANT USAGE ON SCHEMA public
  TO api_maintenance_owner;

GRANT SELECT, UPDATE ON TABLE public."ApiMaintenanceControl"
  TO api_maintenance_owner;

GRANT INSERT ON TABLE public."ApiMaintenanceAdmission"
  TO api_maintenance_owner;

-- M1.3-A: Atomic API admission
-- Requires prior role bootstrap.
-- Local preparation only; not approved for production execution.


CREATE UNIQUE INDEX "ApiMaintenanceAdmission_capabilityHash_key"
ON "ApiMaintenanceAdmission"("capabilityHash");
CREATE FUNCTION api_maintenance.admit_api_request(
  p_instance_id TEXT,
  p_request_category TEXT,
  p_lease_seconds INTEGER
)
RETURNS TABLE (
  admission_id TEXT,
  admitted_generation INTEGER,
  admission_capability TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_state public."ApiMaintenanceState";
  v_generation INTEGER;
  v_admission_id TEXT;
  v_capability TEXT;
  v_capability_hash TEXT;
BEGIN
  IF p_instance_id IS NULL
     OR length(btrim(p_instance_id)) = 0
     OR p_request_category IS NULL
     OR length(btrim(p_request_category)) = 0
  THEN
    RAISE EXCEPTION 'Invalid admission parameters';
  END IF;

  IF p_lease_seconds IS NULL
     OR p_lease_seconds < 1
     OR p_lease_seconds > 300
  THEN
    RAISE EXCEPTION 'Invalid admission lease';
  END IF;

  SELECT c."state", c."generation"
    INTO v_state, v_generation
  FROM public."ApiMaintenanceControl" AS c
  WHERE c."id" = 'singleton'
  FOR UPDATE;

  IF NOT FOUND OR v_state <> 'NORMAL' THEN
    RAISE EXCEPTION 'API maintenance admission unavailable';
  END IF;

  v_admission_id := gen_random_uuid()::text;

  v_capability := encode(
    api_maintenance.gen_random_bytes(32),
    'hex'
  );

  v_capability_hash := encode(
    api_maintenance.digest(
      decode(v_capability, 'hex'),
      'sha256'
    ),
    'hex'
  );

  INSERT INTO public."ApiMaintenanceAdmission" (
    "id",
    "generation",
    "instanceId",
    "capabilityHash",
    "status",
    "admittedAt",
    "lastHeartbeatAt",
    "expiresAt",
    "requestCategory"
  )
  VALUES (
    v_admission_id,
    v_generation,
    p_instance_id,
    v_capability_hash,
    'ACTIVE',
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP + make_interval(secs => p_lease_seconds),
    p_request_category
  );

  admission_id := v_admission_id;
  admitted_generation := v_generation;
  admission_capability := v_capability;

  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.admit_api_request(
  TEXT, TEXT, INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.admit_api_request(
  TEXT, TEXT, INTEGER
) TO api_maintenance_runtime;

ALTER FUNCTION api_maintenance.admit_api_request(
  TEXT, TEXT, INTEGER
) OWNER TO api_maintenance_owner;

-- M1.3-B: Capability-protected admission completion.
-- An expired admission remains unresolved for reconciliation.

GRANT SELECT, UPDATE ON TABLE public."ApiMaintenanceAdmission"
  TO api_maintenance_owner;

CREATE FUNCTION api_maintenance.complete_api_request(
  p_admission_id TEXT,
  p_capability TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hash TEXT;
  v_status public."ApiMaintenanceAdmissionStatus";
  v_expires_at TIMESTAMP(3);
BEGIN
  IF p_admission_id IS NULL
     OR length(btrim(p_admission_id)) = 0
     OR p_capability IS NULL
     OR p_capability !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'Invalid admission credentials';
  END IF;

  SELECT a."capabilityHash", a."status", a."expiresAt"
    INTO v_hash, v_status, v_expires_at
  FROM public."ApiMaintenanceAdmission" AS a
  WHERE a."id" = p_admission_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_hash <> encode(
       api_maintenance.digest(
         decode(p_capability, 'hex'),
         'sha256'
       ),
       'hex'
     )
  THEN
    RAISE EXCEPTION 'Admission authorization failed';
  END IF;

  IF v_status <> 'ACTIVE'
     OR v_expires_at <= clock_timestamp()
  THEN
    RAISE EXCEPTION 'Admission completion unavailable';
  END IF;

  UPDATE public."ApiMaintenanceAdmission"
  SET
    "status" = 'COMPLETED',
    "completedAt" = clock_timestamp()
  WHERE "id" = p_admission_id;

  RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.complete_api_request(
  TEXT, TEXT
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.complete_api_request(
  TEXT, TEXT
) TO api_maintenance_runtime;

ALTER FUNCTION api_maintenance.complete_api_request(
  TEXT, TEXT
) OWNER TO api_maintenance_owner;

-- M1.3-C: Capability-protected admission heartbeat.
-- An expired admission cannot be revived by heartbeat.

CREATE FUNCTION api_maintenance.heartbeat_api_request(
  p_admission_id TEXT,
  p_capability TEXT,
  p_lease_seconds INTEGER
)
RETURNS TIMESTAMP(3)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_hash TEXT;
  v_status public."ApiMaintenanceAdmissionStatus";
  v_control_state public."ApiMaintenanceState";
  v_control_generation INTEGER;
  v_admission_generation INTEGER;
  v_expires_at TIMESTAMP(3);
  v_now TIMESTAMP(3);
  v_new_expires_at TIMESTAMP(3);
BEGIN
  IF p_admission_id IS NULL
     OR length(btrim(p_admission_id)) = 0
     OR p_capability IS NULL
     OR p_capability !~ '^[0-9a-f]{64}$'
  THEN
    RAISE EXCEPTION 'Invalid admission credentials';
  END IF;

  IF p_lease_seconds IS NULL
     OR p_lease_seconds < 1
     OR p_lease_seconds > 300
  THEN
    RAISE EXCEPTION 'Invalid admission lease';
  END IF;

  SELECT c."state", c."generation"
    INTO v_control_state, v_control_generation
  FROM public."ApiMaintenanceControl" AS c
  WHERE c."id" = 'singleton'
  FOR UPDATE;

  IF NOT FOUND OR v_control_state <> 'NORMAL' THEN
    RAISE EXCEPTION 'Admission heartbeat unavailable';
  END IF;

  SELECT
    a."capabilityHash",
    a."status",
    a."expiresAt",
    a."generation"
    INTO
      v_hash,
      v_status,
      v_expires_at,
      v_admission_generation
  FROM public."ApiMaintenanceAdmission" AS a
  WHERE a."id" = p_admission_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_hash <> encode(
       api_maintenance.digest(
         decode(p_capability, 'hex'),
         'sha256'
       ),
       'hex'
     )
  THEN
    RAISE EXCEPTION 'Admission authorization failed';
  END IF;

  v_now := clock_timestamp();

  IF v_status <> 'ACTIVE'
     OR v_expires_at <= v_now
     OR v_admission_generation <> v_control_generation
  THEN
    RAISE EXCEPTION 'Admission heartbeat unavailable';
  END IF;

  v_new_expires_at := v_now + make_interval(
    secs => p_lease_seconds
  );

  UPDATE public."ApiMaintenanceAdmission"
  SET
    "lastHeartbeatAt" = v_now,
    "expiresAt" = v_new_expires_at
  WHERE "id" = p_admission_id;

  RETURN v_new_expires_at;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.heartbeat_api_request(
  TEXT, TEXT, INTEGER
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.heartbeat_api_request(
  TEXT, TEXT, INTEGER
) TO api_maintenance_runtime;

ALTER FUNCTION api_maintenance.heartbeat_api_request(
  TEXT, TEXT, INTEGER
) OWNER TO api_maintenance_owner;

-- M1.3-E: Operator-controlled maintenance activation.
-- The operator identity must ultimately come from independently
-- authenticated operator context, not an untrusted API parameter.

GRANT SELECT, UPDATE ON TABLE public."ApiMaintenanceControl"
  TO api_maintenance_owner;

GRANT INSERT ON TABLE public."ApiMaintenanceAudit"
  TO api_maintenance_owner;

CREATE FUNCTION api_maintenance.activate_api_maintenance(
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
    "activatedBy" = btrim(p_actor_id),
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
    btrim(p_actor_id),
    'ACTIVATE_DRAINING',
    v_new_generation,
    'NORMAL',
    'DRAINING',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_new_generation;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.activate_api_maintenance(
  TEXT, TEXT
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.activate_api_maintenance(
  TEXT, TEXT
) TO api_maintenance_operator;

ALTER FUNCTION api_maintenance.activate_api_maintenance(
  TEXT, TEXT
) OWNER TO api_maintenance_owner;

-- M1.3-F: Operator-controlled maintenance abort.
-- Abort does not reconcile, delete, or complete admissions.
-- Generation remains unchanged.

CREATE FUNCTION api_maintenance.abort_api_maintenance(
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
    btrim(p_actor_id),
    'ABORT_DRAINING',
    v_generation,
    'DRAINING',
    'NORMAL',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_generation;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.abort_api_maintenance(
  TEXT, TEXT
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.abort_api_maintenance(
  TEXT, TEXT
) TO api_maintenance_operator;

ALTER FUNCTION api_maintenance.abort_api_maintenance(
  TEXT, TEXT
) OWNER TO api_maintenance_owner;

-- M1.3-G: Operator-controlled release from QUIESCENT.
-- Release does not modify admissions or verification records.

CREATE FUNCTION api_maintenance.release_api_maintenance(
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
    btrim(p_actor_id),
    'RELEASE_QUIESCENT',
    v_generation,
    'QUIESCENT',
    'NORMAL',
    jsonb_build_object('reasonRecorded', TRUE)
  );

  RETURN v_generation;
END;
$$;

REVOKE ALL ON FUNCTION api_maintenance.release_api_maintenance(
  TEXT, TEXT
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION api_maintenance.release_api_maintenance(
  TEXT, TEXT
) TO api_maintenance_operator;

ALTER FUNCTION api_maintenance.release_api_maintenance(
  TEXT, TEXT
) OWNER TO api_maintenance_owner;

-- M1 permanent object ownership.
-- The temporary migration identity must not retain
-- ownership of maintenance tables or enum types.

ALTER TABLE public."ApiMaintenanceControl"
  OWNER TO api_maintenance_owner;

ALTER TABLE public."ApiMaintenanceAdmission"
  OWNER TO api_maintenance_owner;

ALTER TABLE public."ApiMaintenanceVerification"
  OWNER TO api_maintenance_owner;

ALTER TABLE public."ApiMaintenanceAudit"
  OWNER TO api_maintenance_owner;

ALTER TYPE public."ApiMaintenanceState"
  OWNER TO api_maintenance_owner;

ALTER TYPE public."ApiMaintenanceAdmissionStatus"
  OWNER TO api_maintenance_owner;

ALTER TYPE public."ApiMaintenanceVerificationStatus"
  OWNER TO api_maintenance_owner;
-- Remove the redundant explicit CREATE grant.
-- Schema ownership itself retains owner authority.
REVOKE CREATE ON SCHEMA api_maintenance
  FROM api_maintenance_owner;

-- Finalize dedicated maintenance schema ownership.
-- All security-definer functions have already been created
-- and assigned to api_maintenance_owner.

ALTER SCHEMA api_maintenance
  OWNER TO api_maintenance_owner;

COMMIT;