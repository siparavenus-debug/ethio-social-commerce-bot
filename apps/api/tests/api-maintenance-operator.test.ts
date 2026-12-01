import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  executeMaintenanceOperator,
  MAINTENANCE_OPERATOR_LOGIN,
  MAINTENANCE_OPERATOR_ROLE,
  type MaintenanceOperatorAction,
  type MaintenanceOperatorConnection,
  type MaintenanceOperatorQueryResult,
  type MaintenanceOperatorRequest
} from "../src/services/api-maintenance-operator";

import {
  parseMaintenanceOperatorArguments,
  runMaintenanceOperatorCli
} from "../src/scripts/api-maintenance-operator";

const LOGIN = MAINTENANCE_OPERATOR_LOGIN;
const ROLE = MAINTENANCE_OPERATOR_ROLE;

const SECRET = "mock-secret-never-print";
const REASON = "Approved test maintenance";

const URL =
  `postgresql://${LOGIN}:${SECRET}@127.0.0.1:5432/` +
  "ethio_commerce_test?sslmode=disable";

const REQUEST: MaintenanceOperatorRequest = {
  action: "ACTIVATE",
  reason: REASON
};

const LOGIN_ROW = {
  session_identity: LOGIN,
  effective_identity: LOGIN,
  can_login: true,
  is_superuser: false,
  can_create_database: false,
  can_create_role: false,
  inherits_privileges: false,
  can_replicate: false,
  bypasses_rls: false
};

const MEMBERSHIP_ROW = {
  role_name: ROLE,
  admin_option: false,
  inherit_option: false,
  set_option: true,
  target_can_login: false,
  target_is_superuser: false,
  target_can_create_database: false,
  target_can_create_role: false,
  target_inherits_privileges: false,
  target_can_replicate: false,
  target_bypasses_rls: false,
  target_has_parent_membership: false
};

function response(
  command: string,
  rows: Record<string, unknown>[] = []
): MaintenanceOperatorQueryResult {
  return { command, rows };
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

function setup() {
  const query = vi.fn(
    async (
      sql: string,
      _values?: unknown[]
    ): Promise<MaintenanceOperatorQueryResult> => {
      if (sql === "BEGIN") {
        return response("BEGIN");
      }

      if (sql === "COMMIT") {
        return response("COMMIT");
      }

      if (sql === "ROLLBACK") {
        return response("ROLLBACK");
      }

      if (sql.startsWith("SET LOCAL ")) {
        return response("SET");
      }

      if (sql.includes("AS can_login")) {
        return response("SELECT", [LOGIN_ROW]);
      }

      if (sql.includes("target_has_parent_membership")) {
        return response("SELECT", [MEMBERSHIP_ROW]);
      }

      if (sql.includes("AS effective_identity")) {
        return response("SELECT", [{
          session_identity: LOGIN,
          effective_identity: ROLE
        }]);
      }

      if (sql.startsWith("SELECT api_maintenance.")) {
        return response("SELECT", [{ generation: 7 }]);
      }

      throw new Error("Unexpected mocked SQL");
    }
  );

  const connect = vi.fn(async () => undefined);
  const end = vi.fn(async () => undefined);

  const connection: MaintenanceOperatorConnection = {
    connect,
    query,
    end
  };

  const factory = vi.fn(
    (_connectionString: string) => connection
  );

  const defaultQuery = query.getMockImplementation()!;

  function override(
    predicate: (sql: string) => boolean,
    handler: () => Promise<MaintenanceOperatorQueryResult>
  ) {
    query.mockImplementation((sql, values) => {
      return predicate(sql)
        ? handler()
        : defaultQuery(sql, values);
    });
  }

  function execute(
    request: MaintenanceOperatorRequest = REQUEST,
    connectionString: string | undefined = URL
  ) {
    return executeMaintenanceOperator(
      request,
      connectionString,
      factory
    );
  }

  function operations() {
    return query.mock.calls.filter(([sql]) =>
      sql.startsWith("SELECT api_maintenance.")
    );
  }

  function commands() {
    return query.mock.calls.map(([sql]) => sql);
  }

  return {
    query,
    connect,
    end,
    factory,
    execute,
    override,
    operations,
    commands
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("maintenance operator request validation", () => {
  it.each([
    { action: "DELETE", reason: REASON },
    { action: "ACTIVATE", reason: "" },
    { action: "ACTIVATE", reason: "   " },
    { action: "ACTIVATE", reason: null },
    { action: "ACTIVATE", reason: "bad\0reason" },
    { action: "ACTIVATE", reason: REASON, actor: "forged" },
    { action: "ACTIVATE", reason: REASON, role: "postgres" },
    { action: "ACTIVATE", reason: REASON, sql: "SELECT 1" },
    null
  ])("rejects invalid request %# before connecting", async (request) => {
    const context = setup();

    const result = await context.execute(
      request as MaintenanceOperatorRequest
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_REQUEST"
    });

    expect(context.factory).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    "",
    " ",
    "not-a-url",
    "https://example.invalid",
    "postgresql://postgres:secret@127.0.0.1/test",
    `postgresql://${LOGIN}@127.0.0.1/test`,
    `postgresql://${LOGIN}:secret@127.0.0.1`,
    `postgresql://${LOGIN}:secret@remote.invalid/test`,
    `postgresql://${LOGIN}:secret@remote.invalid/test?sslmode=disable`,
    `postgresql://${LOGIN}:secret@127.0.0.1/test?options=unsafe`,
    `postgresql://${LOGIN}:secret@127.0.0.1/test?sslmode=disable&sslmode=disable`
  ])("rejects invalid configuration %#", async (value) => {
    const context = setup();

    const result = await executeMaintenanceOperator(
      REQUEST,
      value,
      context.factory
    );

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_OPERATOR_CONFIGURATION"
    });

    expect(context.factory).not.toHaveBeenCalled();
  });

  it("accepts verified remote transport configuration", async () => {
    const context = setup();

    const remote =
      `postgresql://${LOGIN}:secret@remote.invalid/test` +
      "?sslmode=verify-full";

    expect(
      await context.execute(REQUEST, remote)
    ).toEqual({
      outcome: "CONFIRMED_SUCCESS",
      generation: 7
    });

    expect(context.factory).toHaveBeenCalledWith(remote);
  });
});

describe("maintenance operator authentication", () => {
  it("rejects connection failure without exposing errors", async () => {
    const context = setup();

    context.connect.mockRejectedValueOnce(
      new Error(URL)
    );

    const result = await context.execute();

    expect(result).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_CONNECTION_FAILED"
    });

    expect(context.query).not.toHaveBeenCalled();
    expect(context.end).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it.each([
    { session_identity: "postgres" },
    { effective_identity: "postgres" },
    { can_login: false },
    { is_superuser: true },
    { can_create_database: true },
    { can_create_role: true },
    { inherits_privileges: true },
    { can_replicate: true },
    { bypasses_rls: true }
  ])("rejects unsafe login identity %#", async (change) => {
    const context = setup();

    context.override(
      sql => sql.includes("AS can_login"),
      async () => response("SELECT", [{
        ...LOGIN_ROW,
        ...change
      }])
    );

    expect(await context.execute()).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_IDENTITY_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
    expect(context.commands()).not.toContain(
      "SET LOCAL ROLE api_maintenance_operator"
    );
    expect(context.commands()).toContain("ROLLBACK");
    expect(context.end).toHaveBeenCalledTimes(1);
  });

  it.each([
    [],
    [LOGIN_ROW, LOGIN_ROW]
  ])("rejects invalid identity cardinality %#", async (rows) => {
    const context = setup();

    context.override(
      sql => sql.includes("AS can_login"),
      async () => response("SELECT", rows)
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_IDENTITY_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
  });
});

describe("maintenance operator authorization", () => {
  it.each([
    { role_name: "api_maintenance_owner" },
    { admin_option: true },
    { inherit_option: true },
    { set_option: false },
    { target_can_login: true },
    { target_is_superuser: true },
    { target_can_create_database: true },
    { target_can_create_role: true },
    { target_inherits_privileges: true },
    { target_can_replicate: true },
    { target_bypasses_rls: true },
    { target_has_parent_membership: true }
  ])("rejects unsafe membership %#", async (change) => {
    const context = setup();

    context.override(
      sql => sql.includes("target_has_parent_membership"),
      async () => response("SELECT", [{
        ...MEMBERSHIP_ROW,
        ...change
      }])
    );

    expect(await context.execute()).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_MEMBERSHIP_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
    expect(context.commands()).not.toContain(
      "SET LOCAL ROLE api_maintenance_operator"
    );
  });

  it.each([
    [],
    [
      MEMBERSHIP_ROW,
      { ...MEMBERSHIP_ROW, role_name: "unexpected_role" }
    ]
  ])("rejects unexpected membership count %#", async (rows) => {
    const context = setup();

    context.override(
      sql => sql.includes("target_has_parent_membership"),
      async () => response("SELECT", rows)
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_MEMBERSHIP_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
  });

  it("rejects failed SET LOCAL ROLE", async () => {
    const context = setup();

    context.override(
      sql => sql === "SET LOCAL ROLE api_maintenance_operator",
      async () => {
        throw new Error("permission denied");
      }
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_ROLE_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
  });

  it.each([
    {
      session_identity: LOGIN,
      effective_identity: LOGIN
    },
    {
      session_identity: "unexpected",
      effective_identity: ROLE
    }
  ])("rejects incorrect effective identity %#", async (row) => {
    const context = setup();

    context.override(
      sql =>
        sql.includes("AS effective_identity") &&
        !sql.includes("AS can_login"),
      async () => response("SELECT", [row])
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_ROLE_REJECTED"
    });

    expect(context.operations()).toHaveLength(0);
  });
});

describe("maintenance operator control execution", () => {
  it.each([
    ["ACTIVATE", "activate_api_maintenance"],
    ["ABORT", "abort_api_maintenance"],
    ["RELEASE", "release_api_maintenance"]
  ] as const)("executes only the fixed %s operation", async (
    action,
    functionName
  ) => {
    const context = setup();

    const reason = "  Approved 'quoted' reason  ";

    const result = await context.execute({
      action,
      reason
    });

    expect(result).toEqual({
      outcome: "CONFIRMED_SUCCESS",
      generation: 7
    });

    expect(context.operations()).toEqual([[
      `SELECT api_maintenance.${functionName}($1::text, $2::text) AS generation`,
      [LOGIN, reason.trim()]
    ]]);

    const commands = context.commands();

    expect(commands[0]).toBe("BEGIN");

    expect(commands).toContain(
      "SET LOCAL statement_timeout = '30s'"
    );

    expect(commands).toContain(
      "SET LOCAL lock_timeout = '5s'"
    );

    expect(commands).toContain(
      "SET LOCAL synchronous_commit = on"
    );

    expect(commands.indexOf(
      "SET LOCAL ROLE api_maintenance_operator"
    )).toBeLessThan(
      commands.findIndex(sql =>
        sql.startsWith("SELECT api_maintenance.")
      )
    );

    expect(commands[commands.length - 1]).toBe("COMMIT");
    expect(commands).not.toContain("ROLLBACK");
    expect(context.factory).toHaveBeenCalledTimes(1);
    expect(context.end).toHaveBeenCalledTimes(1);
  });

  it.each([
    [],
    [{ generation: 1 }, { generation: 2 }],
    [{ generation: null }],
    [{ generation: "7" }],
    [{ generation: -1 }],
    [{ generation: 1.5 }],
    [{ generation: NaN }],
    [{ generation: Infinity }],
    [{ generation: 2147483648 }],
    [{ generation: 7, unexpected: true }],
    [{}]
  ])("rejects malformed operation result %#", async (rows) => {
    const context = setup();

    context.override(
      sql => sql.startsWith("SELECT api_maintenance."),
      async () => response("SELECT", rows)
    );

    expect(await context.execute()).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_CONTROL_RESULT"
    });

    expect(context.commands()).toContain("ROLLBACK");
    expect(context.commands()).not.toContain("COMMIT");
    expect(context.operations()).toHaveLength(1);
  });

  it.each([0, 2147483647])(
    "accepts valid generation boundary %s",
    async generation => {
      const context = setup();

      context.override(
        sql => sql.startsWith("SELECT api_maintenance."),
        async () => response("SELECT", [{ generation }])
      );

      expect(await context.execute()).toEqual({
        outcome: "CONFIRMED_SUCCESS",
        generation
      });
    }
  );
});

describe("maintenance operator transaction integrity", () => {
  it("rejects an unexpected BEGIN result", async () => {
    const context = setup();

    context.override(
      sql => sql === "BEGIN",
      async () => response("UNKNOWN")
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "TRANSACTION_START_FAILED"
    });

    expect(context.operations()).toHaveLength(0);
  });

  it("rejects an unexpected transaction configuration result", async () => {
    const context = setup();

    context.override(
      sql => sql.startsWith("SET LOCAL statement_timeout"),
      async () => response("UNKNOWN")
    );

    expect(await context.execute()).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "TRANSACTION_CONFIGURATION_FAILED"
    });

    expect(context.operations()).toHaveLength(0);
    expect(context.commands()).toContain("ROLLBACK");
  });

  it("rejects a control failure after confirmed rollback", async () => {
    const context = setup();

    context.override(
      sql => sql.startsWith("SELECT api_maintenance."),
      async () => {
        throw new Error(SECRET);
      }
    );

    expect(await context.execute()).toEqual({
      outcome: "REJECTED",
      reasonCode: "CONTROL_OPERATION_REJECTED"
    });

    expect(context.commands()).toContain("ROLLBACK");
    expect(context.commands()).not.toContain("COMMIT");
    expect(context.operations()).toHaveLength(1);
  });

  it("preserves uncertainty when rollback fails", async () => {
    const context = setup();

    context.override(
      sql =>
        sql.startsWith("SELECT api_maintenance.") ||
        sql === "ROLLBACK",
      async () => {
        throw new Error(SECRET);
      }
    );

    expect(await context.execute()).toEqual({
      outcome: "UNCONFIRMED",
      reasonCode: "CONTROL_OUTCOME_UNCONFIRMED"
    });

    expect(context.operations()).toHaveLength(1);
    expect(context.factory).toHaveBeenCalledTimes(1);
  });

  it("does not report success for COMMIT returning ROLLBACK", async () => {
    const context = setup();

    context.override(
      sql => sql === "COMMIT",
      async () => response("ROLLBACK")
    );

    expect(await context.execute()).toEqual({
      outcome: "REJECTED",
      reasonCode: "TRANSACTION_ROLLED_BACK"
    });
  });

  it("preserves uncertainty after unexpected commit command tag", async () => {
    const context = setup();

    context.override(
      sql => sql === "COMMIT",
      async () => response("UNKNOWN")
    );

    expect(await context.execute()).toEqual({
      outcome: "UNCONFIRMED",
      reasonCode: "COMMIT_OUTCOME_UNKNOWN"
    });
  });

  it("does not retry after a lost COMMIT response", async () => {
    const context = setup();

    context.override(
      sql => sql === "COMMIT",
      async () => {
        throw new Error(URL);
      }
    );

    const result = await context.execute();

    expect(result).toEqual({
      outcome: "UNCONFIRMED",
      reasonCode: "COMMIT_OUTCOME_UNKNOWN"
    });

    expect(context.operations()).toHaveLength(1);
    expect(context.commands().filter(
      sql => sql === "COMMIT"
    )).toHaveLength(1);

    expect(context.commands()).not.toContain("ROLLBACK");
    expect(context.factory).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("preserves confirmed success after cleanup failure", async () => {
    const context = setup();

    context.end.mockRejectedValueOnce(
      new Error(URL)
    );

    expect(await context.execute()).toEqual({
      outcome: "CONFIRMED_SUCCESS",
      generation: 7,
      cleanupWarning: true
    });
  });
});

describe("maintenance operator deadline behavior", () => {
  it("bounds connection establishment", async () => {
    vi.useFakeTimers();

    const context = setup();

    context.connect.mockImplementation(
      () => never<void>()
    );

    const pending = context.execute();

    await vi.advanceTimersByTimeAsync(5_001);

    expect(await pending).toEqual({
      outcome: "REJECTED",
      reasonCode: "OPERATOR_CONNECTION_FAILED"
    });

    expect(context.operations()).toHaveLength(0);
    expect(context.end).toHaveBeenCalledTimes(1);
  });

  it("preserves uncertainty after operation timeout", async () => {
    vi.useFakeTimers();

    const context = setup();

    context.override(
      sql => sql.startsWith("SELECT api_maintenance."),
      () => never<MaintenanceOperatorQueryResult>()
    );

    const pending = context.execute();

    await vi.advanceTimersByTimeAsync(45_001);

    expect(await pending).toEqual({
      outcome: "UNCONFIRMED",
      reasonCode: "CONTROL_OUTCOME_UNCONFIRMED"
    });

    expect(context.operations()).toHaveLength(1);
    expect(context.commands()).not.toContain("COMMIT");
    expect(context.end).toHaveBeenCalledTimes(1);
  });

  it("preserves uncertainty after commit timeout", async () => {
    vi.useFakeTimers();

    const context = setup();

    context.override(
      sql => sql === "COMMIT",
      () => never<MaintenanceOperatorQueryResult>()
    );

    const pending = context.execute();

    await vi.advanceTimersByTimeAsync(45_001);

    expect(await pending).toEqual({
      outcome: "UNCONFIRMED",
      reasonCode: "COMMIT_OUTCOME_UNKNOWN"
    });

    expect(context.operations()).toHaveLength(1);
    expect(context.end).toHaveBeenCalledTimes(1);
  });

  it("bounds cleanup waiting after confirmed commit", async () => {
    vi.useFakeTimers();

    const context = setup();

    context.end.mockImplementation(
      () => never<void>()
    );

    const pending = context.execute();

    await vi.advanceTimersByTimeAsync(45_001);

    expect(await pending).toEqual({
      outcome: "CONFIRMED_SUCCESS",
      generation: 7,
      cleanupWarning: true
    });
  });
});

describe("maintenance operator CLI", () => {
  it.each([
    [],
    ["activate"],
    ["delete", "--reason", REASON],
    ["activate", "--actor", "forged"],
    ["activate", "--reason", ""],
    ["activate", "--reason", "   "],
    ["activate", "--reason", "--force"],
    ["activate", "--reason", REASON, "--force"],
    ["activate", "--reason", REASON, "--reason", REASON],
    ["constructor", "--reason", REASON],
    ["__proto__", "--reason", REASON]
  ].map(args => ({ args })))("rejects invalid CLI arguments %#", async ({ args }) => {
    const executor = vi.fn();

    expect(
      parseMaintenanceOperatorArguments(args)
    ).toBeUndefined();

    const result = await runMaintenanceOperatorCli(
      args,
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      executor
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toEqual({
      outcome: "REJECTED",
      reasonCode: "INVALID_ARGUMENTS"
    });

    expect(executor).not.toHaveBeenCalled();
  });

  it("does not fall back to other database credentials", async () => {
    const executor = vi.fn();

    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      {
        DATABASE_URL: URL,
        TEST_DATABASE_URL: URL,
        API_MAINTENANCE_DATABASE_URL: URL
      },
      executor
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({
      outcome: "REJECTED",
      reasonCode: "INVALID_OPERATOR_CONFIGURATION"
    });

    expect(executor).not.toHaveBeenCalled();
  });

  it.each([
    ["activate", "ACTIVATE"],
    ["abort", "ABORT"],
    ["release", "RELEASE"]
  ] as const)("passes only approved %s arguments", async (
    argument,
    action
  ) => {
    const executor = vi.fn(async () => ({
      outcome: "CONFIRMED_SUCCESS" as const,
      generation: 7
    }));

    const result = await runMaintenanceOperatorCli(
      [argument, "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      executor
    );

    expect(executor).toHaveBeenCalledExactlyOnceWith(
      { action, reason: REASON },
      URL
    );

    expect(result.exitCode).toBe(0);

    expect(JSON.parse(result.output)).toEqual({
      operation: action,
      outcome: "CONFIRMED_SUCCESS",
      generation: 7
    });

    expect(result.output).not.toContain(SECRET);
    expect(result.output).not.toContain(REASON);
  });

  it.each([
    ["REJECTED", 1],
    ["UNCONFIRMED", 2]
  ] as const)("maps %s to the correct exit code", async (
    outcome,
    exitCode
  ) => {
    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      async () => ({
        outcome,
        reasonCode: "COMMIT_OUTCOME_UNKNOWN"
      })
    );

    expect(result.exitCode).toBe(exitCode);
    expect(JSON.parse(result.output).outcome).toBe(outcome);
  });

  it("sanitizes an unexpected executor error", async () => {
    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      async () => {
        throw new Error(URL);
      }
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output)).toMatchObject({
      outcome: "UNCONFIRMED",
      reasonCode: "OPERATOR_EXECUTION_FAILURE"
    });

    expect(result.output).not.toContain(SECRET);
  });

  it("sanitizes unknown reason codes", async () => {
    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      async () => ({
        outcome: "REJECTED",
        reasonCode: URL
      })
    );

    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.output).reasonCode).toBe(
      "OPERATOR_EXECUTION_FAILURE"
    );

    expect(result.output).not.toContain(SECRET);
  });

  it("rejects malformed successful outcomes", async () => {
    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      async () => ({
        outcome: "CONFIRMED_SUCCESS",
        generation: -1
      })
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.output)).toMatchObject({
      outcome: "UNCONFIRMED",
      reasonCode: "INVALID_EXECUTION_OUTCOME"
    });
  });

  it("preserves sanitized cleanup warning", async () => {
    const result = await runMaintenanceOperatorCli(
      ["activate", "--reason", REASON],
      { API_MAINTENANCE_OPERATOR_DATABASE_URL: URL },
      async () => ({
        outcome: "CONFIRMED_SUCCESS",
        generation: 7,
        cleanupWarning: true
      })
    );

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.output)).toMatchObject({
      outcome: "CONFIRMED_SUCCESS",
      cleanupWarning: true
    });
  });
});
