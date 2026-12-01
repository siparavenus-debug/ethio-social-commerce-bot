-- Gate 15.6 Part B - B8.4-B / M1
-- Verifier role-isolation preflight.
-- Local preparation only. Not approved for production execution.
-- Read-only checks; no role or privilege modifications.
--
-- Requires PostgreSQL 16+ membership-option catalog fields.
-- Execute only against an explicitly authorized isolated database.

BEGIN TRANSACTION READ ONLY;

DO $$
DECLARE
  v_executor_oid OID;
  v_verifier_oid OID;
  v_role RECORD;
BEGIN
  SELECT oid INTO v_verifier_oid
  FROM pg_roles
  WHERE rolname = 'api_maintenance_verifier';

  IF v_verifier_oid IS NULL THEN
    RAISE EXCEPTION
      'Verifier privilege role is missing';
  END IF;

  -- Independently verify the non-login verifier privilege role.
  -- This detects privilege drift after role bootstrap.
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE oid = v_verifier_oid
      AND (
        rolcanlogin
        OR rolsuper
        OR rolcreatedb
        OR rolcreaterole
        OR rolinherit
        OR rolreplication
        OR rolbypassrls
      )
  ) THEN
    RAISE EXCEPTION
      'Unsafe verifier privilege role attributes';
  END IF;

  SELECT oid INTO v_executor_oid
  FROM pg_roles
  WHERE rolname = 'api_maintenance_verifier_executor';

  -- Provisioning remains a separate authorization boundary.
  -- Operational isolation cannot pass without the executor.
  IF v_executor_oid IS NULL THEN
    RAISE EXCEPTION
      'Verifier executor not provisioned; isolation unverified';
  END IF;

  SELECT
    rolcanlogin,
    rolsuper,
    rolcreatedb,
    rolcreaterole,
    rolinherit,
    rolreplication,
    rolbypassrls
  INTO v_role
  FROM pg_roles
  WHERE oid = v_executor_oid;

  IF NOT v_role.rolcanlogin
     OR v_role.rolsuper
     OR v_role.rolcreatedb
     OR v_role.rolcreaterole
     OR v_role.rolinherit
     OR v_role.rolreplication
     OR v_role.rolbypassrls
  THEN
    RAISE EXCEPTION
      'Unsafe verifier executor role attributes';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_auth_members AS m
    WHERE m.member = v_executor_oid
      AND m.roleid = v_verifier_oid
      AND NOT m.admin_option
      AND NOT m.inherit_option
      AND m.set_option
  ) THEN
    RAISE EXCEPTION
      'Approved verifier SET-only membership is missing';
  END IF;

  -- The executor must have no additional direct memberships.
  IF EXISTS (
    SELECT 1
    FROM pg_auth_members AS m
    WHERE m.member = v_executor_oid
      AND m.roleid <> v_verifier_oid
  ) THEN
    RAISE EXCEPTION
      'Unexpected verifier executor membership';
  END IF;

  -- PostgreSQL evaluates recursive membership and SET-role paths.
  IF EXISTS (
    SELECT 1
    FROM pg_roles AS r
    WHERE r.rolname IN (
      'api_maintenance_runtime',
      'api_maintenance_operator',
      'api_maintenance_owner'
    )
    AND (
      pg_has_role(v_executor_oid, r.oid, 'MEMBER')
      OR pg_has_role(v_executor_oid, r.oid, 'USAGE')
      OR pg_has_role(v_executor_oid, r.oid, 'SET')
    )
  ) THEN
    RAISE EXCEPTION
      'Verifier executor reaches prohibited maintenance role';
  END IF;

  -- The verifier privilege role must not itself reach other
  -- maintenance roles through any membership path.
  IF EXISTS (
    SELECT 1
    FROM pg_roles AS r
    WHERE r.rolname IN (
      'api_maintenance_runtime',
      'api_maintenance_operator',
      'api_maintenance_owner'
    )
    AND (
      pg_has_role(v_verifier_oid, r.oid, 'MEMBER')
      OR pg_has_role(v_verifier_oid, r.oid, 'USAGE')
      OR pg_has_role(v_verifier_oid, r.oid, 'SET')
    )
  ) THEN
    RAISE EXCEPTION
      'Verifier privilege role reaches prohibited maintenance role';
  END IF;

  -- All protected tables must exist before privilege validation.
  IF to_regclass('public."ApiMaintenanceControl"') IS NULL
     OR to_regclass('public."ApiMaintenanceAdmission"') IS NULL
     OR to_regclass('public."ApiMaintenanceVerification"') IS NULL
     OR to_regclass('public."ApiMaintenanceAudit"') IS NULL
  THEN
    RAISE EXCEPTION
      'Maintenance schema incomplete; privilege validation unavailable';
  END IF;

  -- The verifier executor and privilege role must not directly
  -- access or mutate maintenance tables.
  -- This also detects applicable PUBLIC and inherited grants.
  IF EXISTS (
    SELECT 1
    FROM (
      VALUES
        ('public."ApiMaintenanceControl"'),
        ('public."ApiMaintenanceAdmission"'),
        ('public."ApiMaintenanceVerification"'),
        ('public."ApiMaintenanceAudit"')
    ) AS protected_table(table_name)
    CROSS JOIN (
      VALUES
        (v_executor_oid),
        (v_verifier_oid)
    ) AS checked_role(role_oid)
    WHERE has_table_privilege(
      checked_role.role_oid,
      protected_table.table_name,
      'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
    )
  ) THEN
    RAISE EXCEPTION
      'Verifier executor has direct maintenance-table privileges';
  END IF;

  -- Existing runtime and operator functions must not be
  -- executable by either verifier identity.
  IF to_regprocedure(
       'api_maintenance.admit_api_request(text,text,integer)'
     ) IS NULL
     OR to_regprocedure(
       'api_maintenance.complete_api_request(text,text)'
     ) IS NULL
     OR to_regprocedure(
       'api_maintenance.heartbeat_api_request(text,text,integer)'
     ) IS NULL
     OR to_regprocedure(
       'api_maintenance.activate_api_maintenance(text,text)'
     ) IS NULL
     OR to_regprocedure(
       'api_maintenance.abort_api_maintenance(text,text)'
     ) IS NULL
     OR to_regprocedure(
       'api_maintenance.release_api_maintenance(text,text)'
     ) IS NULL
  THEN
    RAISE EXCEPTION
      'Maintenance functions incomplete; execution validation unavailable';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      VALUES
        ('api_maintenance.admit_api_request(text,text,integer)'),
        ('api_maintenance.complete_api_request(text,text)'),
        ('api_maintenance.heartbeat_api_request(text,text,integer)'),
        ('api_maintenance.activate_api_maintenance(text,text)'),
        ('api_maintenance.abort_api_maintenance(text,text)'),
        ('api_maintenance.release_api_maintenance(text,text)')
    ) AS protected_function(signature)
    CROSS JOIN (
      VALUES
        (v_executor_oid),
        (v_verifier_oid)
    ) AS checked_role(role_oid)
    WHERE has_function_privilege(
      checked_role.role_oid,
      protected_function.signature,
      'EXECUTE'
    )
  ) THEN
    RAISE EXCEPTION
      'Verifier identity can execute runtime or operator function';
  END IF;

  RAISE NOTICE
    'Verifier role-isolation preflight passed';
END
$$;

COMMIT;