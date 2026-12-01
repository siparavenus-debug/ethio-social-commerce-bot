import { checkServerIdentity } from "node:tls";
import { Client } from "pg";

export const MAINTENANCE_OPERATOR_LOGIN =
  "api_maintenance_operator_login";

export const MAINTENANCE_OPERATOR_ROLE =
  "api_maintenance_operator";

const CONNECTION_TIMEOUT_MS = 5_000;
const STATEMENT_TIMEOUT_MS = 30_000;
const LOCK_TIMEOUT_MS = 5_000;
const EXECUTION_DEADLINE_MS = 45_000;
const CLEANUP_RESERVE_MS = 2_000;

export type MaintenanceOperatorAction =
  | "ACTIVATE"
  | "ABORT"
  | "RELEASE";

export interface MaintenanceOperatorRequest {
  action: MaintenanceOperatorAction;
  reason: string;
}

export type MaintenanceOperatorOutcome =
  | {
      outcome: "CONFIRMED_SUCCESS";
      generation: number;
      cleanupWarning?: true;
    }
  | {
      outcome: "REJECTED" | "UNCONFIRMED";
      reasonCode: string;
      cleanupWarning?: true;
    };

export interface MaintenanceOperatorQueryResult {
  rows: Record<string, unknown>[];
  command: string;
}

export interface MaintenanceOperatorConnection {
  connect(): Promise<void>;

  query(
    text: string,
    values?: unknown[]
  ): Promise<MaintenanceOperatorQueryResult>;

  end(): Promise<void>;
}

export type MaintenanceOperatorConnectionFactory = (
  connectionString: string
) => MaintenanceOperatorConnection;

const OPERATION_SQL: Record<
  MaintenanceOperatorAction,
  string
> = {
  ACTIVATE:
    "SELECT api_maintenance.activate_api_maintenance($1::text, $2::text) AS generation",
  ABORT:
    "SELECT api_maintenance.abort_api_maintenance($1::text, $2::text) AS generation",
  RELEASE:
    "SELECT api_maintenance.release_api_maintenance($1::text, $2::text) AS generation"
};

const IDENTITY_SQL = `
SELECT
  session_user::text AS session_identity,
  current_user::text AS effective_identity,
  r.rolcanlogin AS can_login,
  r.rolsuper AS is_superuser,
  r.rolcreatedb AS can_create_database,
  r.rolcreaterole AS can_create_role,
  r.rolinherit AS inherits_privileges,
  r.rolreplication AS can_replicate,
  r.rolbypassrls AS bypasses_rls
FROM pg_catalog.pg_roles AS r
WHERE r.rolname = session_user
`;

const MEMBERSHIP_SQL = `
SELECT
  target.rolname::text AS role_name,
  membership.admin_option,
  membership.inherit_option,
  membership.set_option,
  target.rolcanlogin AS target_can_login,
  target.rolsuper AS target_is_superuser,
  target.rolcreatedb AS target_can_create_database,
  target.rolcreaterole AS target_can_create_role,
  target.rolinherit AS target_inherits_privileges,
  target.rolreplication AS target_can_replicate,
  target.rolbypassrls AS target_bypasses_rls,
  EXISTS (
    SELECT 1
    FROM pg_catalog.pg_auth_members AS parent_membership
    WHERE parent_membership.member = target.oid
  ) AS target_has_parent_membership
FROM pg_catalog.pg_auth_members AS membership
JOIN pg_catalog.pg_roles AS target
  ON target.oid = membership.roleid
JOIN pg_catalog.pg_roles AS member_role
  ON member_role.oid = membership.member
WHERE member_role.rolname = session_user
`;

const EFFECTIVE_IDENTITY_SQL = `
SELECT
  session_user::text AS session_identity,
  current_user::text AS effective_identity
`;

function createConnection(
  connectionString: string
): MaintenanceOperatorConnection {
  const configuration =
    parseOperatorConnectionConfiguration(connectionString);

  if (!configuration || hasConflictingPostgresEnvironment()) {
    throw new Error("Invalid operator configuration");
  }

  const client = new Client({
    ...configuration,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
    lock_timeout: LOCK_TIMEOUT_MS,
    application_name: "api-maintenance-operator",
    client_encoding: "UTF8"
  });

  // Prevent an idle connection error from becoming an
  // unhandled process-level EventEmitter error.
  // Raw driver errors must not be printed.
  client.on("error", () => undefined);

  return {
    async connect() {
      await client.connect();
    },

    async query(text, values) {
      const result = await client.query(text, values);

      return {
        rows: result.rows,
        command: result.command
      };
    },

    async end() {
      await client.end();
    }
  };
}

class OperatorDeadlineError extends Error {
  constructor() {
    super("Operator execution deadline exceeded");
  }
}

function withinDeadline<T>(
  operation: () => Promise<T>,
  deadline: number
): Promise<T> {
  const remaining = deadline - Date.now();

  if (remaining <= 0) {
    return Promise.reject(new OperatorDeadlineError());
  }

  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new OperatorDeadlineError());
    }, remaining);

    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        }
      );
  });
}

function isAction(
  value: unknown
): value is MaintenanceOperatorAction {
  return (
    value === "ACTIVATE" ||
    value === "ABORT" ||
    value === "RELEASE"
  );
}

function isValidRequest(
  request: MaintenanceOperatorRequest
): boolean {
  return (
    request !== null &&
    typeof request === "object" &&
    Object.keys(request).length === 2 &&
    Object.prototype.hasOwnProperty.call(request, "action") &&
    Object.prototype.hasOwnProperty.call(request, "reason") &&
    isAction(request.action) &&
    typeof request.reason === "string" &&
    request.reason.trim().length > 0 &&
    !request.reason.includes("\0")
  );
}

function hasConflictingPostgresEnvironment(): boolean {
  return Object.keys(process.env).some(
    (key) =>
      /^PG/i.test(key) ||
      key.toUpperCase() === "NODE_TLS_REJECT_UNAUTHORIZED"
  );
}

function parseOperatorConnectionConfiguration(
  value: unknown
) {
  if (
    typeof value !== "string" ||
    !value ||
    value !== value.trim() ||
    /[\u0000-\u0020\u007f]/.test(value)
  ) {
    return undefined;
  }

  try {
    const parsed = new URL(value);

    if (
      (
        parsed.protocol !== "postgresql:" &&
        parsed.protocol !== "postgres:"
      ) ||
      parsed.hash ||
      value.includes("#") ||
      !parsed.hostname ||
      !parsed.password ||
      parsed.pathname.length <= 1 ||
      !Array.from(parsed.searchParams.keys()).every(
        (key) => key === "sslmode"
      ) ||
      parsed.searchParams.getAll("sslmode").length > 1
    ) {
      return undefined;
    }

    const user = decodeURIComponent(parsed.username);
    const password = decodeURIComponent(parsed.password);
    const database = decodeURIComponent(
      parsed.pathname.slice(1)
    );

    const host = parsed.hostname.startsWith("[") &&
      parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;

    const port = parsed.port
      ? Number(parsed.port)
      : 5432;

    if (
      user !== MAINTENANCE_OPERATOR_LOGIN ||
      !password ||
      !database ||
      !host ||
      /[\u0000-\u001f\u007f]/.test(password) ||
      /[\u0000-\u001f\u007f]/.test(database) ||
      /[\u0000-\u0020\u007f/%\\]/.test(host) ||
      parsed.pathname.slice(1).includes("/") ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return undefined;
    }

    const loopback =
      host === "127.0.0.1" ||
      host === "::1";

    const sslmode = parsed.searchParams.get("sslmode");

    if (
      sslmode !== null &&
      sslmode !== "disable" &&
      sslmode !== "verify-full"
    ) {
      return undefined;
    }

    if (!loopback && sslmode !== "verify-full") {
      return undefined;
    }

    return {
      user,
      password,
      host,
      port,
      database,
      ssl: sslmode === "verify-full"
        ? {
            rejectUnauthorized: true,
            checkServerIdentity: (
              _hostname: string,
              certificate: import("node:tls").PeerCertificate
            ) => checkServerIdentity(host, certificate)
          }
        : false
    };
  } catch {
    return undefined;
  }
}

function isValidConnectionString(
  value: unknown
): value is string {
  return parseOperatorConnectionConfiguration(value) !== undefined;
}

function singleRow(
  result: MaintenanceOperatorQueryResult
): Record<string, unknown> | undefined {
  if (
    result.command !== "SELECT" ||
    !Array.isArray(result.rows) ||
    result.rows.length !== 1
  ) {
    return undefined;
  }

  const row = result.rows[0];

  return row && typeof row === "object"
    ? row
    : undefined;
}

function hasSafeLoginIdentity(
  row: Record<string, unknown> | undefined
): boolean {
  return (
    !!row &&
    row.session_identity === MAINTENANCE_OPERATOR_LOGIN &&
    row.effective_identity === MAINTENANCE_OPERATOR_LOGIN &&
    row.can_login === true &&
    row.is_superuser === false &&
    row.can_create_database === false &&
    row.can_create_role === false &&
    row.inherits_privileges === false &&
    row.can_replicate === false &&
    row.bypasses_rls === false
  );
}

function hasSafeMembership(
  row: Record<string, unknown> | undefined
): boolean {
  return (
    !!row &&
    row.role_name === MAINTENANCE_OPERATOR_ROLE &&
    row.admin_option === false &&
    row.inherit_option === false &&
    row.set_option === true &&
    row.target_can_login === false &&
    row.target_is_superuser === false &&
    row.target_can_create_database === false &&
    row.target_can_create_role === false &&
    row.target_inherits_privileges === false &&
    row.target_can_replicate === false &&
    row.target_bypasses_rls === false &&
    row.target_has_parent_membership === false
  );
}

function isValidGeneration(
  value: unknown
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 2147483647
  );
}

function rejected(
  reasonCode: string
): MaintenanceOperatorOutcome {
  return {
    outcome: "REJECTED",
    reasonCode
  };
}

function unconfirmed(
  reasonCode: string
): MaintenanceOperatorOutcome {
  return {
    outcome: "UNCONFIRMED",
    reasonCode
  };
}

export async function executeMaintenanceOperator(
  request: MaintenanceOperatorRequest,
  connectionString: string | undefined,
  connectionFactory: MaintenanceOperatorConnectionFactory =
    createConnection
): Promise<MaintenanceOperatorOutcome> {
  if (!isValidRequest(request)) {
    return rejected("INVALID_REQUEST");
  }

  if (
    !isValidConnectionString(connectionString) ||
    hasConflictingPostgresEnvironment()
  ) {
    return rejected("INVALID_OPERATOR_CONFIGURATION");
  }

  const deadline = Date.now() + EXECUTION_DEADLINE_MS;
  const workDeadline = deadline - CLEANUP_RESERVE_MS;

  const action = request.action;
  const reason = request.reason.trim();

  let connection:
    | MaintenanceOperatorConnection
    | undefined;

  let transactionStarted = false;
  let operationDispatched = false;
  let commitDispatched = false;
  let rollbackConfirmed = false;
  let cleanupWarning = false;

  let failureCode = "OPERATOR_CONNECTION_FAILED";

  let result: MaintenanceOperatorOutcome =
    rejected(failureCode);

  try {
    connection = connectionFactory(connectionString);

    const activeConnection = connection;

    const query = (
      text: string,
      values?: unknown[]
    ) =>
      withinDeadline(
        () => activeConnection.query(text, values),
        workDeadline
      );

    await withinDeadline(
      () => activeConnection.connect(),
      Math.min(
        workDeadline,
        Date.now() + CONNECTION_TIMEOUT_MS
      )
    );

    failureCode = "TRANSACTION_START_FAILED";

    const begin = await query("BEGIN");

    if (begin.command !== "BEGIN") {
      throw new Error("Unexpected transaction result");
    }

    transactionStarted = true;

    failureCode = "TRANSACTION_CONFIGURATION_FAILED";

    const statementTimeout = await query(
      "SET LOCAL statement_timeout = '30s'"
    );

    const lockTimeout = await query(
      "SET LOCAL lock_timeout = '5s'"
    );

    const synchronousCommit = await query(
      "SET LOCAL synchronous_commit = on"
    );

    if (
      statementTimeout.command !== "SET" ||
      lockTimeout.command !== "SET" ||
      synchronousCommit.command !== "SET"
    ) {
      throw new Error("Unexpected configuration result");
    }

    failureCode = "OPERATOR_IDENTITY_REJECTED";

    const identity = singleRow(
      await query(IDENTITY_SQL)
    );

    if (!hasSafeLoginIdentity(identity)) {
      throw new Error("Operator identity rejected");
    }

    const actor = identity!.session_identity as string;

    failureCode = "OPERATOR_MEMBERSHIP_REJECTED";

    const membership = singleRow(
      await query(MEMBERSHIP_SQL)
    );

    if (!hasSafeMembership(membership)) {
      throw new Error("Operator membership rejected");
    }

    failureCode = "OPERATOR_ROLE_REJECTED";

    const roleResult = await query(
      "SET LOCAL ROLE api_maintenance_operator"
    );

    if (roleResult.command !== "SET") {
      throw new Error("Unexpected role result");
    }

    const effectiveIdentity = singleRow(
      await query(EFFECTIVE_IDENTITY_SQL)
    );

    if (
      !effectiveIdentity ||
      effectiveIdentity.session_identity !== actor ||
      effectiveIdentity.effective_identity !==
        MAINTENANCE_OPERATOR_ROLE
    ) {
      throw new Error("Effective role rejected");
    }

    failureCode = "CONTROL_OPERATION_REJECTED";
    operationDispatched = true;

    const operationResult = singleRow(
      await query(
        OPERATION_SQL[action],
        [actor, reason]
      )
    );

    failureCode = "INVALID_CONTROL_RESULT";

    if (
      !operationResult ||
      Object.keys(operationResult).length !== 1 ||
      !isValidGeneration(operationResult.generation)
    ) {
      throw new Error("Invalid control result");
    }

    const generation = operationResult.generation;

    failureCode = "COMMIT_OUTCOME_UNKNOWN";
    commitDispatched = true;

    const commit = await query("COMMIT");

    if (commit.command === "COMMIT") {
      transactionStarted = false;

      result = {
        outcome: "CONFIRMED_SUCCESS",
        generation
      };
    } else if (commit.command === "ROLLBACK") {
      transactionStarted = false;
      rollbackConfirmed = true;

      result = rejected("TRANSACTION_ROLLED_BACK");
    } else {
      result = unconfirmed("COMMIT_OUTCOME_UNKNOWN");
    }
  } catch {
    if (commitDispatched) {
      result = unconfirmed("COMMIT_OUTCOME_UNKNOWN");
    } else {
      if (connection && transactionStarted) {
        const activeConnection = connection;

        try {
          const rollback = await withinDeadline(
            () => activeConnection.query("ROLLBACK"),
            workDeadline
          );

          rollbackConfirmed =
            rollback.command === "ROLLBACK";
        } catch {
          rollbackConfirmed = false;
        }
      }

      if (operationDispatched && !rollbackConfirmed) {
        result = unconfirmed(
          "CONTROL_OUTCOME_UNCONFIRMED"
        );
      } else {
        result = rejected(failureCode);
      }
    }
  } finally {
    if (connection) {
      const activeConnection = connection;

      // Start cleanup even if the execution budget
      // has already expired.
      const cleanup = Promise.resolve().then(
        () => activeConnection.end()
      );

      // Observe a late cleanup rejection.
      void cleanup.catch(() => undefined);

      try {
        await withinDeadline(
          () => cleanup,
          deadline
        );
      } catch {
        cleanupWarning = true;
      }
    }
  }

  return cleanupWarning
    ? { ...result, cleanupWarning: true }
    : result;
}
