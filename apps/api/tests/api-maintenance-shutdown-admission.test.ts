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
  createMaintenanceAdmissionMiddleware
} from "../src/middleware/api-maintenance-admission.js";

import type {
  ApiMaintenanceAdmission
} from "../src/services/api-maintenance-admission.js";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceShutdownControl
} from "../src/services/api-maintenance-shutdown-control.js";

import {
  createMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

const ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

const SECOND_ADMISSION_ID =
  "22222222-2222-4222-8222-222222222222";

const ALLOWED_ORIGIN = "https://example.test";

function admission(
  admissionId = ADMISSION_ID
): ApiMaintenanceAdmission {
  return {
    admissionId,
    admittedGeneration: 0,
    admissionCapability: "a".repeat(64)
  };
}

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

function request(
  method = "POST",
  path = "/protected",
  headers: Record<string, string> = {}
): Request {
  return {
    method,
    path,
    headers
  } as unknown as Request;
}

function response() {
  const res = {
    headersSent: false,
    status: vi.fn(),
    json: vi.fn()
  };

  res.status.mockReturnValue(res);

  res.json.mockImplementation(() => {
    res.headersSent = true;
    return res;
  });

  return {
    raw: res,
    response: res as unknown as Response
  };
}

function setup() {
  const control = new ApiMaintenanceShutdownControl();

  const coordinator =
    new ApiMaintenanceCoordinator();

  const heartbeatOperation = vi.fn(
    async () => new Date(Date.now() + 60_000)
  );

  const heartbeatScheduler =
    new ApiMaintenanceHeartbeatScheduler(
      coordinator,
      heartbeatOperation
    );

  const lifecycleAttachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      heartbeatScheduler
    );

  const admit = vi.fn(
    async (): Promise<ApiMaintenanceAdmission> =>
      admission()
  );

  const reportUnresolvedAdmission = vi.fn();

  const middleware =
    createMaintenanceAdmissionMiddleware({
      shutdownControl: control,
      coordinator,
      lifecycleAttachments,
      allowedOrigins: [ALLOWED_ORIGIN],
      admit,
      reportUnresolvedAdmission
    });

  return {
    control,
    coordinator,
    heartbeatScheduler,
    heartbeatOperation,
    lifecycleAttachments,
    admit,
    reportUnresolvedAdmission,
    middleware
  };
}

async function flushAdmission(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("API maintenance shutdown admission", () => {
  it("rejects protected admission after cutoff without invoking durable admission", () => {
    const context = setup();
    const res = response();
    const next = vi.fn();

    context.control.beginShutdown("SIGTERM");

    context.middleware(
      request(),
      res.response,
      next
    );

    expect(res.raw.status).toHaveBeenCalledWith(503);

    expect(res.raw.json).toHaveBeenCalledWith({
      error: "Maintenance admission unavailable."
    });

    expect(context.admit).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(0);

    expect(
      context.coordinator.getActiveAdmissionCount()
    ).toBe(0);
  });

  it("rejects subsequent protected requests while an earlier admission is pending", async () => {
    const context = setup();

    const pending =
      deferred<ApiMaintenanceAdmission>();

    context.admit.mockReturnValueOnce(
      pending.promise
    );

    const first = response();
    const second = response();

    const firstNext = vi.fn();
    const secondNext = vi.fn();

    context.middleware(
      request(),
      first.response,
      firstNext
    );

    expect(context.admit).toHaveBeenCalledTimes(1);

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(1);

    context.control.beginShutdown("SIGINT");

    context.middleware(
      request(),
      second.response,
      secondNext
    );

    expect(second.raw.status).toHaveBeenCalledWith(503);
    expect(secondNext).not.toHaveBeenCalled();
    expect(context.admit).toHaveBeenCalledTimes(1);

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(1);

    pending.resolve(admission());

    await flushAdmission();

    expect(first.raw.status).toHaveBeenCalledWith(503);
    expect(firstNext).not.toHaveBeenCalled();

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(0);

    expect(
      context.coordinator.getUnresolvedAdmissionCount()
    ).toBe(1);
  });

  it("registers late confirmed ownership before fencing it without protected execution", async () => {
    const context = setup();

    const pending =
      deferred<ApiMaintenanceAdmission>();

    const register = vi.spyOn(
      context.coordinator,
      "registerAdmission"
    );

    const markProcessing = vi.spyOn(
      context.coordinator,
      "markProcessing"
    );

    const attach = vi.spyOn(
      context.lifecycleAttachments,
      "attach"
    );

    const markUnresolved = vi.spyOn(
      context.coordinator,
      "markUnresolved"
    );

    const complete = vi.spyOn(
      context.coordinator,
      "completeAdmission"
    );

    context.admit.mockReturnValueOnce(
      pending.promise
    );

    const res = response();
    const next = vi.fn();

    context.middleware(
      request(),
      res.response,
      next
    );

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(1);

    context.control.beginShutdown("SIGTERM");

    pending.resolve(admission());

    await flushAdmission();

    expect(register).toHaveBeenCalledTimes(1);

    expect(register).toHaveBeenCalledWith(
      admission()
    );

    expect(markUnresolved).toHaveBeenCalledWith(
      ADMISSION_ID
    );

    expect(
      register.mock.invocationCallOrder[0]
    ).toBeLessThan(
      markUnresolved.mock.invocationCallOrder[0]
    );

    expect(markProcessing).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();

    expect(
      context.heartbeatOperation
    ).not.toHaveBeenCalled();

    expect(
      context.reportUnresolvedAdmission
    ).toHaveBeenCalledWith({
      admissionId: ADMISSION_ID,
      reason: "LOCAL_OWNERSHIP_FAILURE"
    });

    expect(
      context.coordinator.getUnresolvedAdmissionCount()
    ).toBe(1);

    expect(
      context.coordinator.getActiveAdmissionCount()
    ).toBe(0);

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(0);

    expect(res.raw.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("does not invent ownership when a pending admission rejects after cutoff", async () => {
    const context = setup();

    const pending =
      deferred<ApiMaintenanceAdmission>();

    const register = vi.spyOn(
      context.coordinator,
      "registerAdmission"
    );

    const complete = vi.spyOn(
      context.coordinator,
      "completeAdmission"
    );

    context.admit.mockReturnValueOnce(
      pending.promise
    );

    const res = response();
    const next = vi.fn();

    context.middleware(
      request(),
      res.response,
      next
    );

    context.control.beginShutdown("SIGTERM");

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(1);

    pending.reject(
      new Error("Synthetic uncertain admission outcome")
    );

    await flushAdmission();

    expect(register).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();

    expect(
      context.reportUnresolvedAdmission
    ).not.toHaveBeenCalled();

    expect(context.admit).toHaveBeenCalledTimes(1);

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(0);

    expect(res.raw.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("accounts for multiple pending admissions independently", async () => {
    const context = setup();

    const firstPending =
      deferred<ApiMaintenanceAdmission>();

    const secondPending =
      deferred<ApiMaintenanceAdmission>();

    context.admit
      .mockReturnValueOnce(firstPending.promise)
      .mockReturnValueOnce(secondPending.promise);

    const first = response();
    const second = response();

    const firstNext = vi.fn();
    const secondNext = vi.fn();

    context.middleware(
      request(),
      first.response,
      firstNext
    );

    context.middleware(
      request(),
      second.response,
      secondNext
    );

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(2);

    context.control.beginShutdown("SIGTERM");

    firstPending.resolve(admission());

    await flushAdmission();

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(1);

    expect(
      context.coordinator.getUnresolvedAdmissionCount()
    ).toBe(1);

    secondPending.resolve(
      admission(SECOND_ADMISSION_ID)
    );

    await flushAdmission();

    expect(
      context.control.getPendingAdmissionCount()
    ).toBe(0);

    expect(
      context.coordinator.getUnresolvedAdmissionCount()
    ).toBe(2);

    expect(firstNext).not.toHaveBeenCalled();
    expect(secondNext).not.toHaveBeenCalled();

    expect(first.raw.status).toHaveBeenCalledWith(503);
    expect(second.raw.status).toHaveBeenCalledWith(503);
  });

  it("preserves normal admission and releases accounting after ownership handoff", async () => {
    const context = setup();

    const res = response();

    const next = vi.fn(() => {
      expect(
        context.control.getPendingAdmissionCount()
      ).toBe(0);

      expect(
        context.coordinator.getActiveAdmissionCount()
      ).toBe(1);

      expect(
        context.lifecycleAttachments.has(ADMISSION_ID)
      ).toBe(true);
    });

    try {
      context.middleware(
        request(),
        res.response,
        next
      );

      expect(
        context.control.getPendingAdmissionCount()
      ).toBe(1);

      await flushAdmission();

      expect(next).toHaveBeenCalledTimes(1);
      expect(context.admit).toHaveBeenCalledTimes(1);
      expect(res.raw.status).not.toHaveBeenCalled();

      expect(
        context.reportUnresolvedAdmission
      ).not.toHaveBeenCalled();
    } finally {
      context.heartbeatScheduler.stop(
        ADMISSION_ID
      );
    }
  });

  it("preserves exact static health bypass after cutoff", () => {
    const context = setup();
    const res = response();
    const next = vi.fn();

    context.control.beginShutdown("SIGTERM");

    context.middleware(
      request("GET", "/health"),
      res.response,
      next
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(context.admit).not.toHaveBeenCalled();
    expect(res.raw.status).not.toHaveBeenCalled();
  });

  it("preserves approved CORS preflight bypass after cutoff", () => {
    const context = setup();
    const res = response();
    const next = vi.fn();

    context.control.beginShutdown("SIGTERM");

    context.middleware(
      request("OPTIONS", "/protected", {
        origin: ALLOWED_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type"
      }),
      res.response,
      next
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(context.admit).not.toHaveBeenCalled();
    expect(res.raw.status).not.toHaveBeenCalled();
  });

  it("does not exempt database health from shutdown admission cutoff", () => {
    const context = setup();
    const res = response();
    const next = vi.fn();

    context.control.beginShutdown("SIGTERM");

    context.middleware(
      request("GET", "/health/db"),
      res.response,
      next
    );

    expect(res.raw.status).toHaveBeenCalledWith(503);
    expect(context.admit).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("uses the shared runtime shutdown control in the admission middleware", () => {
    const connect = vi.fn(() => {
      throw new Error(
        "Database connection must not be requested"
      );
    });

    const pool = {
      connect
    } as unknown as Pool;

    const runtime = createMaintenanceRuntime({
      pool,
      coordinator: new ApiMaintenanceCoordinator(),
      allowedOrigins: [ALLOWED_ORIGIN],
      reportUnresolvedAdmission: vi.fn()
    });

    const res = response();
    const next = vi.fn();

    runtime.shutdownControl.beginShutdown(
      "SIGINT"
    );

    runtime.admissionMiddleware(
      request(),
      res.response,
      next
    );

    expect(res.raw.status).toHaveBeenCalledWith(503);
    expect(connect).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();

    expect(
      runtime.shutdownControl.getPendingAdmissionCount()
    ).toBe(0);
  });
});
