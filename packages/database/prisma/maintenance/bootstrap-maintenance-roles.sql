-- Gate 15.6 Part B - B8.4-B / M1
-- Maintenance role bootstrap.
-- Local preparation only. Not authorized for production execution.
--
-- This script must be executed only by a separately authorized
-- database administrator in an approved environment.
--
-- No LOGIN roles, passwords, or existing credentials are changed.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'api_maintenance_runtime'
  ) THEN
    CREATE ROLE api_maintenance_runtime
      NOLOGIN
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOSUPERUSER;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'api_maintenance_operator'
  ) THEN
    CREATE ROLE api_maintenance_operator
      NOLOGIN
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOSUPERUSER;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'api_maintenance_verifier'
  ) THEN
    CREATE ROLE api_maintenance_verifier
      NOLOGIN
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOSUPERUSER
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'api_maintenance_owner'
  ) THEN
    CREATE ROLE api_maintenance_owner
      NOLOGIN
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOSUPERUSER;
  END IF;
END
$$;

-- No role memberships are granted here.
-- No schema/table/function privileges are granted here.
-- No existing role permissions are revoked here.
-- No credentials are created or modified here.
-- M1 role-security validation
-- Reject unsafe pre-existing roles rather than silently accepting them.
-- Validate both role attributes and existing memberships.

DO $$
DECLARE
  v_role RECORD;
BEGIN
  FOR v_role IN
    SELECT
      rolname,
      rolcanlogin,
      rolsuper,
      rolcreatedb,
      rolcreaterole,
      rolinherit,
      rolreplication,
      rolbypassrls
    FROM pg_roles
    WHERE rolname IN (
      'api_maintenance_runtime',
      'api_maintenance_operator',
      'api_maintenance_verifier',
      'api_maintenance_owner'
    )
  LOOP
    IF v_role.rolcanlogin
       OR v_role.rolsuper
       OR v_role.rolcreatedb
       OR v_role.rolcreaterole
       OR v_role.rolinherit
       OR v_role.rolreplication
       OR v_role.rolbypassrls
    THEN
      RAISE EXCEPTION
        'Unsafe maintenance role attributes: %',
        v_role.rolname;
    END IF;
  END LOOP;

  IF (
    SELECT count(*)
    FROM pg_roles
    WHERE rolname IN (
      'api_maintenance_runtime',
      'api_maintenance_operator',
      'api_maintenance_verifier',
      'api_maintenance_owner'
    )
  ) <> 4 THEN
    RAISE EXCEPTION
      'Expected four maintenance roles';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members AS m
    JOIN pg_roles AS member_role
      ON member_role.oid = m.member
    JOIN pg_roles AS granted_role
      ON granted_role.oid = m.roleid
    WHERE (
      member_role.rolname IN (
        'api_maintenance_runtime',
        'api_maintenance_operator',
        'api_maintenance_verifier',
        'api_maintenance_owner'
      )
      OR granted_role.rolname IN (
        'api_maintenance_runtime',
        'api_maintenance_operator',
        'api_maintenance_verifier',
        'api_maintenance_owner'
      )
    )
    AND NOT (
      member_role.rolname = 'api_maintenance_verifier_executor'
      AND granted_role.rolname = 'api_maintenance_verifier'
      AND NOT m.admin_option
      AND NOT m.inherit_option
      AND m.set_option
    )
  ) THEN
    RAISE EXCEPTION
      'Unexpected maintenance role membership';
  END IF;
END
$$;

COMMIT;
