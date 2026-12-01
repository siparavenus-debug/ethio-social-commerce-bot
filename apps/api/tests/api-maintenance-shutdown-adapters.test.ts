import type { Pool } from "pg";

import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  ApiMaintenanceShutdownControl
} from "../src/services/api-maintenance-shutdown-control.js";

import {
  createMaintenanceHeartbeatOperation
} from "../src/services/api-maintenance-heartbeat-adapter.js";

import {
  createMaintenanceCompletionOperation
} from "../src/services/api-maintenance-completion-adapter.js";

const ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

const CAPABILITY = "a".repeat(64);

type OperationKind = "heartbeat" | "completion";

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function setup() {
  let now = 0;
  let holdRole = false;

  const control =
    new ApiMaintenanceShutdownControl(() => now);

  const roleReady = deferred<{
    rowCount: number;
    rows: unknown[];
  }>();

  const expiry =
    new Date(Date.now() + 60_000);

  const query = vi.fn(
    async (sql: string, ..._args: unknown[]) => {
      const normalized = sql
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();

      if (/^select\b.*\bsession_user\b/.test(normalized)) {
        return {
          rowCount: 1,
          rows: [{
            authenticated_role:
              "api_maintenance_runtime_login"
          }]
        };
      }

      if (normalized === "set role api_maintenance_runtime") {
        if (holdRole) {
          return roleReady.promise;
        }

        return { rowCount: 0, rows: [] };
      }

      if (normalized === "reset role") {
        return { rowCount: 0, rows: [] };
      }

      if (normalized.includes(
        "api_maintenance.heartbeat_api_request("
      )) {
        return {
          rowCount: 1,
          rows: [{
            lease_expires_at: expiry,
            expires_at: expiry
          }]
        };
      }

      if (normalized.includes(
        "api_maintenance.complete_api_request("
      )) {
        return {
          rowCount: 1,
          rows: [{
            completed: true
          }]
        };
      }

      throw new Error("Unexpected synthetic SQL operation");
    }
  );

  const release = vi.fn();

  const client = { query, release };

  const connect = vi.fn(async () => client);

  const pool = { connect } as unknown as Pool;

  function assertProcessingOpen(): void {
    if (!control.isProcessingOpen()) {
      throw new Error(
        "Maintenance shutdown processing is closed."
      );
    }
  }

  const heartbeat =
    createMaintenanceHeartbeatOperation(
      pool,
      assertProcessingOpen
    );

  const completion =
    createMaintenanceCompletionOperation(
      pool,
      assertProcessingOpen
    );

  function invoke(kind: OperationKind) {
    if (kind === "heartbeat") {
      return heartbeat(
        ADMISSION_ID,
        CAPABILITY,
        60
      );
    }

    return completion(
      ADMISSION_ID,
      CAPABILITY
    );
  }

  function maintenanceQueryCount(): number {
    return query.mock.calls.filter(([sql]) =>
      /api_maintenance\.(heartbeat|complete)_api_request\(/i
        .test(sql)
    ).length;
  }

  function beginGrace(): void {
    control.beginShutdown("SIGTERM");
    now = 10_000;
  }

  function reachDeadline(): void {
    now = 20_000;
  }

  return {
    control,
    client,
    connect,
    query,
    release,
    expiry,
    invoke,
    maintenanceQueryCount,
    beginGrace,
    reachDeadline,
    holdRole() {
      holdRole = true;
    },
    releaseRole() {
      roleReady.resolve({
        rowCount: 0,
        rows: []
      });
    }
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function expectAcquisitionDiscard(
  h: ReturnType<typeof setup>
): void {
  expect(h.connect).toHaveBeenCalledTimes(1);

  expect(h.query.mock.calls).toEqual([
    ["SELECT session_user AS authenticated_role"],
    ["SET ROLE api_maintenance_runtime"]
  ]);

  expect(h.maintenanceQueryCount()).toBe(0);

  expect(h.release).toHaveBeenCalledTimes(1);
  expect(h.release).toHaveBeenCalledWith(true);
}

async function verifyPreAcquisitionCutoff(
  kind: OperationKind
): Promise<void> {
  const h = setup();

  h.beginGrace();
  h.reachDeadline();

  await expect(h.invoke(kind)).rejects.toThrow(
    "Maintenance shutdown processing is closed."
  );

  expect(h.connect).not.toHaveBeenCalled();
  expect(h.query).not.toHaveBeenCalled();
  expect(h.release).not.toHaveBeenCalled();
}

async function verifyDelayedClient(
  kind: OperationKind
): Promise<void> {
  const h = setup();

  const pendingClient =
    deferred<typeof h.client>();

  h.connect.mockReturnValueOnce(
    pendingClient.promise
  );

  h.beginGrace();

  const result = h.invoke(kind).then(
    () => "CONFIRMED",
    () => "REJECTED"
  );

  try {
    expect(h.connect).toHaveBeenCalledTimes(1);

    expect(h.query).not.toHaveBeenCalled();

    expect(h.control.isProcessingOpen()).toBe(true);

    h.reachDeadline();
  } finally {
    pendingClient.resolve(h.client);
    await result;
  }

  expect(await result).toBe("REJECTED");

  expectAcquisitionDiscard(h);
}

async function verifyDelayedRole(
  kind: OperationKind
): Promise<void> {
  const h = setup();

  h.holdRole();
  h.beginGrace();

  const result = h.invoke(kind).then(
    () => "CONFIRMED",
    () => "REJECTED"
  );

  try {
    await flush();

    expect(h.query.mock.calls).toEqual([
      ["SELECT session_user AS authenticated_role"],
      ["SET ROLE api_maintenance_runtime"]
    ]);

    expect(h.maintenanceQueryCount()).toBe(0);

    expect(h.release).not.toHaveBeenCalled();

    expect(h.control.isProcessingOpen()).toBe(true);

    h.reachDeadline();
  } finally {
    h.releaseRole();
    await result;
  }

  expect(await result).toBe("REJECTED");

  expectAcquisitionDiscard(h);
}

function expectSuccessfulAcquisition(
  h: ReturnType<typeof setup>,
  functionName: string
): void {
  expect(h.connect).toHaveBeenCalledTimes(1);

  expect(h.query.mock.calls).toHaveLength(4);

  expect(h.query.mock.calls[0]).toEqual([
    "SELECT session_user AS authenticated_role"
  ]);

  expect(h.query.mock.calls[1]).toEqual([
    "SET ROLE api_maintenance_runtime"
  ]);

  expect(h.query.mock.calls[2][0])
    .toContain(functionName);

  expect(h.query.mock.calls[3]).toEqual([
    "RESET ROLE"
  ]);

  expect(h.maintenanceQueryCount()).toBe(1);

  expect(h.release).toHaveBeenCalledTimes(1);
  expect(h.release).toHaveBeenCalledWith(false);
}

describe("shutdown maintenance adapter acquisition races", () => {
  it("E23 rejects heartbeat before client acquisition", async () => {
    await verifyPreAcquisitionCutoff("heartbeat");
  });

  it("E24 rejects completion before client acquisition", async () => {
    await verifyPreAcquisitionCutoff("completion");
  });

  it("E25 denies heartbeat after delayed client acquisition", async () => {
    await verifyDelayedClient("heartbeat");
  });

  it("E26 denies completion after delayed client acquisition", async () => {
    await verifyDelayedClient("completion");
  });

  it("E27 denies heartbeat after delayed role acquisition", async () => {
    await verifyDelayedRole("heartbeat");
  });

  it("E28 denies completion after delayed role acquisition", async () => {
    await verifyDelayedRole("completion");
  });

  it("E29 permits eligible heartbeat during graceful processing", async () => {
    const h = setup();

    h.beginGrace();

    expect(h.control.isAdmissionOpen()).toBe(false);
    expect(h.control.isProcessingOpen()).toBe(true);

    await expect(
      h.invoke("heartbeat")
    ).resolves.toEqual(h.expiry);

    expectSuccessfulAcquisition(
      h,
      "api_maintenance.heartbeat_api_request("
    );

    expect(h.query.mock.calls[2][1]).toEqual([
      ADMISSION_ID,
      CAPABILITY,
      60
    ]);
  });

  it("E30 permits eligible completion during graceful processing", async () => {
    const h = setup();

    h.beginGrace();

    expect(h.control.isAdmissionOpen()).toBe(false);
    expect(h.control.isProcessingOpen()).toBe(true);

    await expect(
      h.invoke("completion")
    ).resolves.toBeUndefined();

    expectSuccessfulAcquisition(
      h,
      "api_maintenance.complete_api_request("
    );

    expect(h.query.mock.calls[2][1]).toEqual([
      ADMISSION_ID,
      CAPABILITY
    ]);
  });
});
