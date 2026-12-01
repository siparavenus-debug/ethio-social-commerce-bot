import type {
  Request,
  Response
} from "express";

import type { Pool } from "pg";

import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  createMaintenanceRuntime,
  type ApiMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

const OLD_ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

const NEW_ADMISSION_ID =
  "22222222-2222-4222-8222-222222222222";

const ALLOWED_ORIGIN = "https://example.test";

type DurableState =
  | "NORMAL"
  | "DRAINING"
  | "QUIESCENT";

type AdmissionBehavior =
  | "VALID"
  | "QUERY_FAILURE"
  | "EMPTY"
  | "MULTIPLE"
  | "INVALID_GENERATION"
  | "INVALID_CAPABILITY"
  | "UNCERTAIN";

interface DurableAdmission {
  admissionId: string;
  instanceId: string;
  generation: number;
  status: "ACTIVE";
}

const runtimes: ApiMaintenanceRuntime[] = [];

function createAuthority() {
  const durable = {
    state: "NORMAL" as DurableState,
    generation: 7,
    admissions: [] as DurableAdmission[]
  };

  let behavior: AdmissionBehavior = "VALID";
  let connectionUnavailable = false;

  const admissionArguments: unknown[][] = [];
  const statements: string[] = [];

  const query = vi.fn(
    async (
      sql: string,
      values: readonly unknown[] = []
    ) => {
      const normalized =
        sql.replace(/\s+/g, " ").trim();

      statements.push(normalized);

      if (
        normalized ===
        "SELECT session_user AS authenticated_role"
      ) {
        return {
          rowCount: 1,
          rows: [{
            authenticated_role:
              "api_maintenance_runtime_login"
          }]
        };
      }

      if (
        normalized ===
          "SET ROLE api_maintenance_runtime" ||
        normalized === "RESET ROLE"
      ) {
        return {
          rowCount: 0,
          rows: []
        };
      }

      if (
        normalized.includes(
          "api_maintenance.admit_api_request("
        )
      ) {
        admissionArguments.push([...values]);

        if (behavior === "QUERY_FAILURE") {
          throw new Error(
            "Synthetic durable authority unavailable."
          );
        }

        if (durable.state !== "NORMAL") {
          throw new Error(
            "Synthetic durable admission denied."
          );
        }

        const admissionId =
          durable.admissions.length === 0
            ? OLD_ADMISSION_ID
            : NEW_ADMISSION_ID;

        const row = {
          admission_id: admissionId,
          admitted_generation: durable.generation,
          admission_capability: "a".repeat(64)
        };

        if (behavior === "EMPTY") {
          return {
            rowCount: 0,
            rows: []
          };
        }

        if (behavior === "MULTIPLE") {
          return {
            rowCount: 2,
            rows: [row, row]
          };
        }

        if (behavior === "INVALID_GENERATION") {
          return {
            rowCount: 1,
            rows: [{
              ...row,
              admitted_generation: -1
            }]
          };
        }

        if (behavior === "INVALID_CAPABILITY") {
          return {
            rowCount: 1,
            rows: [{
              ...row,
              admission_capability: "invalid"
            }]
          };
        }

        durable.admissions.push({
          admissionId,
          instanceId: String(values[0]),
          generation: durable.generation,
          status: "ACTIVE"
        });

        if (behavior === "UNCERTAIN") {
          throw new Error(
            "Synthetic result lost after durable admission."
          );
        }

        return {
          rowCount: 1,
          rows: [row]
        };
      }

      throw new Error(
        "Unexpected synthetic authority operation."
      );
    }
  );

  const release = vi.fn();

  const connect = vi.fn(async () => {
    if (connectionUnavailable) {
      throw new Error(
        "Synthetic database connection unavailable."
      );
    }

    return { query, release };
  });

  const pool = {
    connect
  } as unknown as Pool;

  return {
    durable,
    statements,
    admissionArguments,
    query,
    release,
    connect,
    pool,

    setBehavior(value: AdmissionBehavior) {
      behavior = value;
    },

    setConnectionUnavailable(value: boolean) {
      connectionUnavailable = value;
    }
  };
}

type Authority = ReturnType<typeof createAuthority>;

function createRuntime(authority: Authority) {
  const reportUnresolvedAdmission = vi.fn();

  const runtime = createMaintenanceRuntime({
    pool: authority.pool,
    coordinator: new ApiMaintenanceCoordinator(),
    allowedOrigins: [ALLOWED_ORIGIN],
    reportUnresolvedAdmission
  });

  runtimes.push(runtime);

  return {
    runtime,
    reportUnresolvedAdmission
  };
}

async function invoke(
  runtime: ApiMaintenanceRuntime,
  options: {
    method?: string;
    path?: string;
    headers?: Request["headers"];
  } = {}
) {
  const request = {
    method: options.method ?? "POST",
    path: options.path ?? "/protected",
    headers: options.headers ?? {}
  } as Request;

  const rawResponse = {
    headersSent: false,
    status: vi.fn(),
    json: vi.fn()
  };

  rawResponse.status.mockReturnValue(rawResponse);

  rawResponse.json.mockImplementation(() => {
    rawResponse.headersSent = true;
    return rawResponse;
  });

  const next = vi.fn();

  runtime.admissionMiddleware(
    request,
    rawResponse as unknown as Response,
    next
  );

  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  return {
    request,
    response: rawResponse,
    next
  };
}

type Invocation = Awaited<ReturnType<typeof invoke>>;

function expectDenied(
  invocation: Invocation,
  runtime: ApiMaintenanceRuntime
) {
  expect(invocation.next).not.toHaveBeenCalled();

  expect(
    invocation.response.status
  ).toHaveBeenCalledWith(503);

  expect(
    invocation.response.json
  ).toHaveBeenCalledWith({
    error: "Maintenance admission unavailable."
  });

  expect(
    runtime.getShutdownActivitySnapshot()
      .pendingAdmissionCount
  ).toBe(0);
}

function stopPreviousRuntime(
  runtime: ApiMaintenanceRuntime
) {
  expect(
    runtime.shutdownControl.beginShutdown("SIGTERM")
  ).toBe(true);

  return runtime.closeShutdownProcessing();
}

function expectNoHistoricalMutation(
  authority: Authority
) {
  const allowedStatements = [
    "SELECT session_user AS authenticated_role",
    "SET ROLE api_maintenance_runtime",
    "RESET ROLE"
  ];

  expect(
    authority.statements.every(
      (statement) =>
        allowedStatements.includes(statement) ||
        statement.includes(
          "api_maintenance.admit_api_request("
        )
    )
  ).toBe(true);
}

describe("API maintenance restart safety", () => {
  afterEach(() => {
    for (const runtime of runtimes.splice(0)) {
      runtime.heartbeatScheduler.stopAll();
    }
  });

  it("R01 requires confirmed NORMAL admission in a fresh runtime", async () => {
    const authority = createAuthority();

    const previous = createRuntime(authority).runtime;

    stopPreviousRuntime(previous);

    const fresh = createRuntime(authority).runtime;

    expect(fresh).not.toBe(previous);

    expect(
      fresh.shutdownControl
    ).not.toBe(previous.shutdownControl);

    expect(
      fresh.coordinator.instanceId
    ).not.toBe(previous.coordinator.instanceId);

    expect(
      previous.shutdownControl.isAdmissionOpen()
    ).toBe(false);

    expect(
      fresh.shutdownControl.isAdmissionOpen()
    ).toBe(true);

    expect(
      fresh.shutdownControl.isShuttingDown()
    ).toBe(false);

    expect(authority.query).not.toHaveBeenCalled();

    const result = await invoke(fresh);

    expect(result.next).toHaveBeenCalledTimes(1);

    expect(
      result.response.status
    ).not.toHaveBeenCalled();

    expect(authority.admissionArguments).toEqual([
      [fresh.coordinator.instanceId, "HTTP", 60]
    ]);

    expect(
      fresh.coordinator.getOwnership(
        OLD_ADMISSION_ID
      )
    ).toMatchObject({
      admittedGeneration: 7,
      state: "PROCESSING"
    });

    expect(authority.release).toHaveBeenCalledWith(false);

    expectNoHistoricalMutation(authority);
  });

  it.each([
    ["R02", "DRAINING"],
    ["R03", "QUIESCENT"]
  ] as const)(
    "%s denies protected admission after restart in %s",
    async (_id, state) => {
      const authority = createAuthority();

      const previous = createRuntime(authority).runtime;

      stopPreviousRuntime(previous);

      authority.durable.state = state;

      const fresh = createRuntime(authority).runtime;

      const result = await invoke(fresh);

      expectDenied(result, fresh);

      expect(
        fresh.shutdownControl.isAdmissionOpen()
      ).toBe(true);

      expect(
        authority.admissionArguments
      ).toHaveLength(1);

      expect(authority.durable.state).toBe(state);
      expect(authority.durable.generation).toBe(7);
      expect(authority.durable.admissions).toEqual([]);

      expect(
        fresh.coordinator.getActiveAdmissionCount()
      ).toBe(0);

      expect(
        authority.release
      ).toHaveBeenCalledWith(true);

      expectNoHistoricalMutation(authority);
    }
  );

  it("R04 fails closed when the database connection is unavailable", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.setConnectionUnavailable(true);

    const fresh = createRuntime(authority).runtime;

    expectDenied(await invoke(fresh), fresh);

    expect(authority.connect).toHaveBeenCalledTimes(1);
    expect(authority.query).not.toHaveBeenCalled();
    expect(authority.release).not.toHaveBeenCalled();

    expect(
      fresh.coordinator.getActiveAdmissionCount()
    ).toBe(0);
  });

  it.each([
    ["R05", "QUERY_FAILURE"],
    ["R06", "EMPTY"],
    ["R07", "MULTIPLE"],
    ["R08", "INVALID_GENERATION"],
    ["R09", "INVALID_CAPABILITY"]
  ] as const)(
    "%s fails closed for %s after restart",
    async (_id, behavior) => {
      const authority = createAuthority();

      stopPreviousRuntime(
        createRuntime(authority).runtime
      );

      authority.setBehavior(behavior);

      const fresh = createRuntime(authority).runtime;

      expectDenied(await invoke(fresh), fresh);

      expect(
        authority.admissionArguments
      ).toHaveLength(1);

      expect(
        fresh.coordinator.getActiveAdmissionCount()
      ).toBe(0);

      expect(
        fresh.coordinator.getUnresolvedAdmissionCount()
      ).toBe(0);

      expect(
        authority.release
      ).toHaveBeenCalledTimes(1);

      expect(
        authority.release
      ).toHaveBeenCalledWith(true);

      expect(authority.durable.admissions).toEqual([]);

      expectNoHistoricalMutation(authority);
    }
  );

  it("R10 preserves uncertain durable ownership without retry or protected execution", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.setBehavior("UNCERTAIN");

    const fresh = createRuntime(authority).runtime;

    expectDenied(await invoke(fresh), fresh);

    expect(
      authority.admissionArguments
    ).toHaveLength(1);

    expect(authority.durable.admissions).toEqual([
      {
        admissionId: OLD_ADMISSION_ID,
        instanceId: fresh.coordinator.instanceId,
        generation: 7,
        status: "ACTIVE"
      }
    ]);

    expect(
      fresh.coordinator.getActiveAdmissionCount()
    ).toBe(0);

    expect(
      authority.release
    ).toHaveBeenCalledWith(true);

    expectNoHistoricalMutation(authority);
  });

  it("R11 preserves historical ownership and generation across restart", async () => {
    const authority = createAuthority();

    const previous = createRuntime(authority).runtime;

    const first = await invoke(previous);

    expect(first.next).toHaveBeenCalledTimes(1);

    const historical = {
      ...authority.durable.admissions[0]!
    };

    const closure = stopPreviousRuntime(previous);

    expect(
      closure.newlyFencedAdmissionCount
    ).toBe(1);

    expect(
      previous.coordinator.getOwnership(
        OLD_ADMISSION_ID
      ).state
    ).toBe("UNRESOLVED");

    expect(authority.durable.admissions).toEqual([
      historical
    ]);

    authority.durable.state = "DRAINING";
    authority.durable.generation = 8;

    const statementsBeforeRestart =
      authority.statements.length;

    const fresh = createRuntime(authority).runtime;

    expect(authority.statements).toHaveLength(
      statementsBeforeRestart
    );

    expect(
      fresh.coordinator.getUnresolvedAdmissionCount()
    ).toBe(0);

    expect(
      () => fresh.coordinator.getOwnership(
        OLD_ADMISSION_ID
      )
    ).toThrow();

    expectDenied(await invoke(fresh), fresh);

    expect(authority.durable.state).toBe("DRAINING");
    expect(authority.durable.generation).toBe(8);

    expect(authority.durable.admissions).toEqual([
      historical
    ]);

    expectNoHistoricalMutation(authority);
  });

  it("R12 does not cache NORMAL authorization across protected requests", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    const fresh = createRuntime(authority).runtime;

    expect(
      (await invoke(fresh)).next
    ).toHaveBeenCalledTimes(1);

    const historical = {
      ...authority.durable.admissions[0]!
    };

    authority.durable.state = "DRAINING";
    authority.durable.generation = 8;

    expectDenied(await invoke(fresh), fresh);

    expect(
      authority.admissionArguments
    ).toHaveLength(2);

    expect(authority.durable.admissions).toEqual([
      historical
    ]);

    expect(authority.durable.generation).toBe(8);

    expectNoHistoricalMutation(authority);
  });

  it("R13 preserves the safe GET /health bypass after restart", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.durable.state = "QUIESCENT";
    authority.setConnectionUnavailable(true);

    const fresh = createRuntime(authority).runtime;

    const result = await invoke(fresh, {
      method: "GET",
      path: "/health"
    });

    expect(result.next).toHaveBeenCalledTimes(1);

    expect(
      result.response.status
    ).not.toHaveBeenCalled();

    expect(authority.connect).not.toHaveBeenCalled();
    expect(authority.query).not.toHaveBeenCalled();
  });

  it("R14 preserves approved preflight bypass after restart", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.durable.state = "DRAINING";

    const fresh = createRuntime(authority).runtime;

    const result = await invoke(fresh, {
      method: "OPTIONS",
      headers: {
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers":
          "content-type, authorization"
      }
    });

    expect(result.next).toHaveBeenCalledTimes(1);
    expect(authority.connect).not.toHaveBeenCalled();
    expect(authority.query).not.toHaveBeenCalled();
  });

  it("R15 keeps database health protected after restart", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.durable.state = "QUIESCENT";

    const fresh = createRuntime(authority).runtime;

    expectDenied(
      await invoke(fresh, {
        method: "GET",
        path: "/health/db"
      }),
      fresh
    );

    expect(
      authority.admissionArguments
    ).toHaveLength(1);

    expectNoHistoricalMutation(authority);
  });

  it("R16 keeps unapproved preflight protected after restart", async () => {
    const authority = createAuthority();

    stopPreviousRuntime(
      createRuntime(authority).runtime
    );

    authority.durable.state = "DRAINING";

    const fresh = createRuntime(authority).runtime;

    expectDenied(
      await invoke(fresh, {
        method: "OPTIONS",
        headers: {
          origin: "https://unapproved.example.test",
          "access-control-request-method": "POST"
        }
      }),
      fresh
    );

    expect(
      authority.admissionArguments
    ).toHaveLength(1);

    expectNoHistoricalMutation(authority);
  });
});
