-- Gate 15.6 Part B - B8.4-B / M1
-- Maintenance ownership preflight.
-- Read-only checks; no role or privilege changes.
-- Intended for an explicitly authorized isolated validation environment.

DO $$
DECLARE
  v_role_name TEXT;
BEGIN
  FOREACH v_role_name IN ARRAY ARRAY[
    'api_maintenance_runtime',
    'api_maintenance_operator',
    'api_maintenance_verifier',
    'api_maintenance_owner'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_roles
      WHERE rolname = v_role_name
    ) THEN
      RAISE EXCEPTION
        'Required maintenance role missing: %',
        v_role_name;
    END IF;
  END LOOP;

  IF NOT pg_catalog.pg_has_role(
    current_user,
    'api_maintenance_owner',
    'SET'
  ) THEN
    RAISE EXCEPTION
      'Migration identity cannot SET ROLE to maintenance owner';
  END IF;

  -- The migration identity must be able to create the
  -- dedicated privileged-function schema.
  -- The maintenance owner must not require CREATE on public.

  IF NOT pg_catalog.has_database_privilege(
    current_user,
    current_database(),
    'CREATE'
  ) THEN
    RAISE EXCEPTION
      'Migration identity lacks database CREATE privilege';
  END IF;

  IF pg_catalog.pg_has_role(
    'api_maintenance_runtime',
    'api_maintenance_owner',
    'SET'
  ) OR pg_catalog.pg_has_role(
    'api_maintenance_operator',
    'api_maintenance_owner',
    'SET'
  ) OR pg_catalog.pg_has_role(
    'api_maintenance_verifier',
    'api_maintenance_owner',
    'SET'
  ) THEN
    RAISE EXCEPTION
      'Runtime, operator, or verifier can assume maintenance owner role';
  END IF;
END
$$;