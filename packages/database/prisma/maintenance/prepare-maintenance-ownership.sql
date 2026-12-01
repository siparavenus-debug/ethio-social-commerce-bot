-- Gate 15.6 Part B - B8.4-B / M1
-- Controlled maintenance ownership preparation.
--
-- Local source preparation only.
-- No production execution authorized.
--
-- This script is read-only.
-- It does not grant role membership or change credentials.
--
-- Required sequence:
-- 1. Run the separate role bootstrap under an authorized administrator.
-- 2. Establish ownership-transfer authority separately.
-- 3. Run the ownership preflight.
-- 4. Apply the maintenance migration transactionally.
-- 5. Remove temporary ownership-transfer authority, if provisioned.
-- 6. Verify final role memberships and function privileges.

SELECT
    current_user AS migration_identity,
    session_user AS session_identity,
    pg_catalog.pg_has_role(
        current_user,
        'api_maintenance_owner',
        'SET'
    ) AS can_assume_maintenance_owner,
    pg_catalog.has_database_privilege(
        current_user,
        current_database(),
        'CREATE'
    ) AS can_create_schema;

-- No GRANT, REVOKE, ALTER ROLE, or SET ROLE commands
-- are performed by this preparation script.