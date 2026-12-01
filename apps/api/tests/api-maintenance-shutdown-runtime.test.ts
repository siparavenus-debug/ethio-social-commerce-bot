import type {
  Request,
  Response
} from "express";

import type { Pool } from "pg";

import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  createMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

const ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;

  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return {
    promise,
    resolve,
    reject
  };
}

function admissionResult() {
  return {
    rowCount: 1,
    rows: [
      {
        admission_id: ADMISSION_ID,
        admitted_generation: 0,
        admission_capability: "a".repeat(64)
      }
    ]
  };
}

function setup() {
  const roleReady = deferred<{
    rows: unknown[];
    rowCount: number;
  }>();

  const roleStarted = deferred<void>();

  const admissionStarted = deferred<void>();

  const pendingAdmission =
    deferred<ReturnType<typeof admissionResult>>();

  let holdRole = false;
  let holdAdmission = false;

  const query = vi.fn(async (sql: string) => {
    const normalized = sql
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();

    if (/^select\b.*\bsession_user\b/.test(normalized)) {
      return {
        rowCount: 1,
        rows: [
          {
            authenticated_role: "api_maintenance_runtime_login"
          }
        ]
      };
    }

    if (normalized.startsWith("set role ")) {
      roleStarted.resolve(undefined);

      if (holdRole) {
        return roleReady.promise;
      }

      return {
        rowCount: 0,
        rows: []
      };
    }

    if (normalized.includes(
      "api_maintenance.admit_api_request("
    )) {
      admissionStarted.resolve(undefined);

      if (holdAdmission) {
        return pendingAdmission.promise;
      }

      return admissionResult();
    }

    if (normalized === "reset role") {
      return {
        rowCount: 0,
        rows: []
      };
    }

    throw new Error("Unexpected synthetic SQL operation");
  });

  const release = vi.fn();

  const client = {
    query,
    release
  };

  const connect = vi.fn(
    async () => client
  );

  const pool = {
    connect
  } as unknown as Pool;

  const reportUnresolvedAdmission = vi.fn();

  const runtime = createMaintenanceRuntime({
    pool,
    coordinator: new ApiMaintenanceCoordinator(),
    allowedOrigins: ["https://example.test"],
    reportUnresolvedAdmission
  });

  const req = {
    method: "POST",
    path: "/protected",
    headers: {}
  } as unknown as Request;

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

  const res =
    rawResponse as unknown as Response;

  const next = vi.fn();

  function invoke(): void {
    runtime.admissionMiddleware(req, res, next);
  }

  function admissionQueryCount(): number {
    return query.mock.calls.filter(([sql]) =>
      sql.toLowerCase().includes(
        "api_maintenance.admit_api_request("
      )
    ).length;
  }

  function resetRoleCount(): number {
    return query.mock.calls.filter(([sql]) =>
      sql.trim().toLowerCase() === "reset role"
    ).length;
  }

  return {
    runtime,
    client,
    connect,
    query,
    release,
    next,
    rawResponse,
    reportUnresolvedAdmission,
    roleReady,
    roleStarted,
    admissionStarted,
    pendingAdmission,
    invoke,
    admissionQueryCount,
    resetRoleCount,
    holdRole: () => {
      holdRole = true;
    },
    holdAdmission: () => {
      holdAdmission = true;
    }
  };
}

async function flushAdmission(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("API maintenance shutdown runtime races", () => {
  it("does not start durable admission when client acquisition finishes after cutoff", async () => {
    const context = setup();

    const pendingClient =
      deferred<typeof context.client>();

    context.connect.mockReturnValueOnce(
      pendingClient.promise
    );

    context.invoke();

    expect(context.connect).toHaveBeenCalledTimes(1);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(1);

    context.runtime.shutdownControl
      .beginShutdown("SIGTERM");

    pendingClient.resolve(context.client);

    await flushAdmission();

    expect(context.query.mock.calls).toEqual([
      ["SELECT session_user AS authenticated_role"],
      ["SET ROLE api_maintenance_runtime"]
    ]);

    expect(context.admissionQueryCount()).toBe(0);
    expect(context.resetRoleCount()).toBe(0);
    expect(context.release).toHaveBeenCalledTimes(1);
    expect(context.release).toHaveBeenCalledWith(true);
    expect(context.next).not.toHaveBeenCalled();

    expect(
      context.rawResponse.status
    ).toHaveBeenCalledWith(503);

    expect(
      context.runtime.coordinator
        .getActiveAdmissionCount()
    ).toBe(0);

    expect(
      context.runtime.coordinator
        .getUnresolvedAdmissionCount()
    ).toBe(0);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(0);
  });

  it("does not start durable admission when role acquisition finishes after cutoff", async () => {
    const context = setup();

    context.holdRole();

    context.invoke();

    await flushAdmission();

    expect(context.query).toHaveBeenCalledWith(
      "SET ROLE api_maintenance_runtime"
    );

    expect(context.admissionQueryCount()).toBe(0);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(1);

    context.runtime.shutdownControl
      .beginShutdown("SIGINT");

    context.roleReady.resolve({
      rows: [],
      rowCount: 0
    });

    await flushAdmission();

    expect(context.query.mock.calls).toEqual([
      ["SELECT session_user AS authenticated_role"],
      ["SET ROLE api_maintenance_runtime"]
    ]);

    expect(context.admissionQueryCount()).toBe(0);
    expect(context.resetRoleCount()).toBe(0);
    expect(context.release).toHaveBeenCalledTimes(1);
    expect(context.release).toHaveBeenCalledWith(true);
    expect(context.next).not.toHaveBeenCalled();

    expect(
      context.rawResponse.status
    ).toHaveBeenCalledWith(503);

    expect(
      context.runtime.coordinator
        .getActiveAdmissionCount()
    ).toBe(0);

    expect(
      context.runtime.coordinator
        .getUnresolvedAdmissionCount()
    ).toBe(0);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(0);
  });

  it("preserves late confirmed ownership when durable admission already started", async () => {
    const context = setup();

    context.holdAdmission();

    context.invoke();

    await flushAdmission();

    expect(context.admissionQueryCount()).toBe(1);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(1);

    context.runtime.shutdownControl
      .beginShutdown("SIGTERM");

    context.pendingAdmission.resolve(
      admissionResult()
    );

    await flushAdmission();

    expect(context.admissionQueryCount()).toBe(1);
    expect(context.resetRoleCount()).toBe(1);
    expect(context.release).toHaveBeenCalledTimes(1);

    expect(
      context.runtime.coordinator
        .getOwnership(ADMISSION_ID)
    ).toEqual({
      admissionId: ADMISSION_ID,
      admittedGeneration: 0,
      state: "UNRESOLVED"
    });

    expect(
      context.runtime.coordinator
        .getUnresolvedAdmissionCount()
    ).toBe(1);

    expect(
      context.runtime.lifecycleAttachments
        .has(ADMISSION_ID)
    ).toBe(false);

    expect(
      context.runtime.shutdownControl
        .getPendingAdmissionCount()
    ).toBe(0);

    expect(
      context.reportUnresolvedAdmission
    ).toHaveBeenCalledTimes(1);

    expect(
      context.reportUnresolvedAdmission
    ).toHaveBeenCalledWith({
      admissionId: ADMISSION_ID,
      reason: "SHUTDOWN_ADMISSION_UNRESOLVED"
    });

    expect(
      context.rawResponse.status
    ).toHaveBeenCalledWith(503);

    expect(context.next).not.toHaveBeenCalled();

    expect(
      context.query.mock.calls.some(([sql]) =>
        sql.toLowerCase().includes(
          "api_maintenance.complete_api_request("
        )
      )
    ).toBe(false);
  });

  it("preserves normal durable admission and ownership handoff before shutdown", async () => {
    const context = setup();

    try {
      context.invoke();

      await flushAdmission();

      expect(context.admissionQueryCount()).toBe(1);
      expect(context.resetRoleCount()).toBe(1);
      expect(context.release).toHaveBeenCalledTimes(1);
      expect(context.next).toHaveBeenCalledTimes(1);

      expect(
        context.runtime.coordinator
          .getOwnership(ADMISSION_ID)
      ).toEqual({
        admissionId: ADMISSION_ID,
        admittedGeneration: 0,
        state: "PROCESSING"
      });

      expect(
        context.runtime.lifecycleAttachments
          .has(ADMISSION_ID)
      ).toBe(true);

      expect(
        context.runtime.shutdownControl
          .getPendingAdmissionCount()
      ).toBe(0);

      expect(
        context.rawResponse.status
      ).not.toHaveBeenCalled();

      expect(
        context.reportUnresolvedAdmission
      ).not.toHaveBeenCalled();
    } finally {
      context.runtime.heartbeatScheduler.stop(
        ADMISSION_ID
      );
    }
  });
});


describe("shutdown runtime closure and activity accounting", () => {
  const SECOND_ID =
    "22222222-2222-4222-8222-222222222222";

  async function admitExisting(
    context: ReturnType<typeof setup>
  ): Promise<void> {
    context.invoke();

    await vi.waitFor(() => {
      expect(context.next).toHaveBeenCalledTimes(1);
    });

    expect(
      context.runtime.coordinator.getOwnership(
        ADMISSION_ID
      ).state
    ).toBe("PROCESSING");
  }

  it("E31 rejects runtime closure before shutdown begins", async () => {
    const context = setup();

    try {
      expect(() =>
        context.runtime.closeShutdownProcessing()
      ).toThrow();

      expect(
        context.runtime.shutdownControl.isAdmissionOpen()
      ).toBe(true);

      expect(
        context.runtime.shutdownControl.isProcessingOpen()
      ).toBe(true);

      await admitExisting(context);

      expect(context.reportUnresolvedAdmission)
        .not.toHaveBeenCalled();
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E32 permanently stops future heartbeat scheduling", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      runtime.shutdownControl.beginShutdown("SIGTERM");
      runtime.closeShutdownProcessing();

      expect(() =>
        runtime.heartbeatScheduler.start(ADMISSION_ID)
      ).toThrow();

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID).state
      ).toBe("UNRESOLVED");

      expect(
        runtime.getShutdownActivitySnapshot()
          .activeMaintenanceOperationCount
      ).toBe(0);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E33 fences and reports unfinished ownership", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;
      const queryCount = context.query.mock.calls.length;

      runtime.shutdownControl.beginShutdown("SIGTERM");

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 1,
        reportingFailureCount: 0
      });

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID).state
      ).toBe("UNRESOLVED");

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledWith({
          admissionId: ADMISSION_ID,
          reason: "SHUTDOWN_PROCESSING_CLOSED"
        });

      expect(context.query).toHaveBeenCalledTimes(queryCount);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E34 reporting failure does not interrupt fencing", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      runtime.coordinator.registerAdmission({
        admissionId: SECOND_ID,
        admittedGeneration: 0,
        admissionCapability: "b".repeat(64)
      });

      context.reportUnresolvedAdmission
        .mockImplementationOnce(() => {
          throw new Error("Synthetic reporting failure");
        });

      runtime.shutdownControl.beginShutdown("SIGTERM");

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 2,
        reportingFailureCount: 1
      });

      for (const id of [ADMISSION_ID, SECOND_ID]) {
        expect(
          runtime.coordinator.getOwnership(id).state
        ).toBe("UNRESOLVED");
      }

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(2);

      expect(
        runtime.getShutdownActivitySnapshot()
          .shutdownReportingFailureCount
      ).toBe(1);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E35 repeated closure does not repeat failed reporting", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      context.reportUnresolvedAdmission
        .mockImplementation(() => {
          throw new Error("Synthetic reporting failure");
        });

      runtime.shutdownControl.beginShutdown("SIGTERM");

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 1,
        reportingFailureCount: 1
      });

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 0,
        reportingFailureCount: 1
      });

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E36 reports individual unresolved transitions before bulk fencing", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      runtime.shutdownControl.beginShutdown("SIGTERM");

      runtime.coordinator.markUnresolved(ADMISSION_ID);
      runtime.coordinator.markUnresolved(ADMISSION_ID);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledWith({
          admissionId: ADMISSION_ID,
          reason: "SHUTDOWN_ADMISSION_UNRESOLVED"
        });

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 0,
        reportingFailureCount: 0
      });

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);

      expect(
        runtime.getShutdownActivitySnapshot()
          .unresolvedAdmissionCount
      ).toBe(1);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E37 preserves pending admission accounting and reports late ownership", async () => {
    const context = setup();

    try {
      const { runtime } = context;

      const pending =
        runtime.shutdownControl.tryBeginAdmission();

      expect(pending).toBeDefined();

      runtime.shutdownControl.beginShutdown("SIGTERM");
      runtime.closeShutdownProcessing();

      expect(
        runtime.getShutdownActivitySnapshot()
          .pendingAdmissionCount
      ).toBe(1);

      runtime.coordinator.registerAdmission({
        admissionId: ADMISSION_ID,
        admittedGeneration: 0,
        admissionCapability: "a".repeat(64)
      });

      runtime.coordinator.markUnresolved(ADMISSION_ID);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledWith({
          admissionId: ADMISSION_ID,
          reason: "SHUTDOWN_PROCESSING_CLOSED"
        });

      pending!.release();
      pending!.release();

      expect(
        runtime.getShutdownActivitySnapshot()
          .pendingAdmissionCount
      ).toBe(0);

      expect(runtime.closeShutdownProcessing())
        .toEqual({
          newlyFencedAdmissionCount: 0,
          reportingFailureCount: 0
        });

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);

      expect(context.connect).not.toHaveBeenCalled();
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E38 preserves active application execution after fencing", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      const release =
        runtime.coordinator.beginApplicationExecution(
          ADMISSION_ID
        );

      try {
        expect(
          runtime.getShutdownActivitySnapshot()
            .activeApplicationExecutionCount
        ).toBe(1);

        runtime.shutdownControl.beginShutdown("SIGTERM");
        runtime.closeShutdownProcessing();

        expect(
          runtime.getShutdownActivitySnapshot()
        ).toMatchObject({
          activeAdmissionCount: 0,
          activeApplicationExecutionCount: 1,
          unresolvedAdmissionCount: 1
        });

        expect(() =>
          runtime.coordinator.beginApplicationExecution(
            ADMISSION_ID
          )
        ).toThrow();
      } finally {
        release();
        release();
      }

      expect(
        runtime.getShutdownActivitySnapshot()
          .activeApplicationExecutionCount
      ).toBe(0);

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID).state
      ).toBe("UNRESOLVED");
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E39 distinguishes historical unresolved ownership from execution", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      runtime.coordinator.markUnresolved(ADMISSION_ID);

      expect(
        runtime.getShutdownActivitySnapshot()
      ).toMatchObject({
        activeAdmissionCount: 0,
        activeApplicationExecutionCount: 0,
        unresolvedAdmissionCount: 1
      });

      runtime.shutdownControl.beginShutdown("SIGTERM");

      expect(runtime.closeShutdownProcessing()).toEqual({
        newlyFencedAdmissionCount: 0,
        reportingFailureCount: 0
      });

      expect(context.reportUnresolvedAdmission)
        .not.toHaveBeenCalled();

      expect(
        runtime.getShutdownActivitySnapshot()
      ).toMatchObject({
        activeAdmissionCount: 0,
        activeApplicationExecutionCount: 0,
        unresolvedAdmissionCount: 1
      });
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });

  it("E40 closure does not issue durable completion or fabricate ownership completion", async () => {
    const context = setup();

    try {
      await admitExisting(context);

      const { runtime } = context;

      const before =
        runtime.getShutdownActivitySnapshot();

      const queryCount = context.query.mock.calls.length;
      const connectCount = context.connect.mock.calls.length;
      const releaseCount = context.release.mock.calls.length;

      runtime.shutdownControl.beginShutdown("SIGTERM");
      runtime.closeShutdownProcessing();

      expect(
        runtime.coordinator.getOwnership(ADMISSION_ID).state
      ).toBe("UNRESOLVED");

      expect(
        runtime.getShutdownActivitySnapshot()
          .pendingApplicationWorkCount
      ).toBe(before.pendingApplicationWorkCount);

      expect(context.query)
        .toHaveBeenCalledTimes(queryCount);

      expect(context.connect)
        .toHaveBeenCalledTimes(connectCount);

      expect(context.release)
        .toHaveBeenCalledTimes(releaseCount);

      expect(context.reportUnresolvedAdmission)
        .toHaveBeenCalledTimes(1);
    } finally {
      context.runtime.heartbeatScheduler.stopAll();
    }
  });
});
