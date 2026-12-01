import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceLifecycleCompletion
} from "../src/services/api-maintenance-lifecycle-completion.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

import {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import {
  createMaintenanceProtectedRoute
} from "../src/services/api-maintenance-protected-route.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function deferred() {
  let resolve!: () => void;

  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function setup(
  durableOperation: () => Promise<void> =
    async () => {}
) {
  const admissionId =
    `protected-route-${++sequence}`;

  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({
    admissionId,
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  });

  coordinator.markProcessing(admissionId);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  };

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler
    );

  const attachment =
    attachments.attach(admissionId);

  const durableCompletion =
    vi.fn(durableOperation);

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler,
      durableCompletion
    );

  const requestExecution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const request = {} as Request;

  bindMaintenanceRequestContext(
    request,
    createMaintenanceRequestContext(
      coordinator,
      attachment
    )
  );

  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();
  const destroy = vi.fn();

  const response = {
    status,
    json,
    destroy,
    headersSent: false,
    writableEnded: false
  } as unknown as Response;

  const reportUnresolved = vi.fn();

  const dependencies = {
    coordinator,
    requestExecution,
    reportUnresolved
  };

  async function invoke(
    workId: string,
    operation: (request: Request) =>
      Promise<{ status: number; body: unknown }>
  ) {
    const handler = createMaintenanceProtectedRoute(
      dependencies,
      workId,
      operation
    );

    await handler(request, response, vi.fn());
  }

  function ownership() {
    return coordinator.getOwnership(
      admissionId
    ).state;
  }

  return {
    admissionId,
    coordinator,
    attachment,
    scheduler,
    durableCompletion,
    request,
    response,
    status,
    json,
    reportUnresolved,
    invoke,
    ownership
  };
}

describe("maintenance protected-route lifecycle", () => {
  it("publishes only after durable completion", async () => {
    const gate = deferred();
    const context = setup(() => gate.promise);

    const operation = vi.fn(async () => ({
      status: 200,
      body: { ok: true }
    }));

    const pending = context.invoke(
      "delayed-completion",
      operation
    );

    await vi.waitFor(() => {
      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();
    });

    expect(context.json).not.toHaveBeenCalled();
    expect(context.ownership())
      .not.toBe("COMPLETED_CONFIRMED");

    gate.resolve();
    await pending;

    expect(context.ownership())
      .toBe("COMPLETED_CONFIRMED");

    expect(context.status).toHaveBeenCalledWith(200);
    expect(context.json).toHaveBeenCalledWith({
      ok: true
    });
    expect(context.reportUnresolved)
      .not.toHaveBeenCalled();
  });

  it("fails closed when durable completion is uncertain", async () => {
    const context = setup(async () => {
      throw new Error("Durable completion uncertain");
    });

    await context.invoke(
      "uncertain-completion",
      async () => ({
        status: 200,
        body: { ok: true }
      })
    );

    expect(context.ownership()).toBe("UNRESOLVED");
    expect(context.status).toHaveBeenCalledWith(503);
    expect(context.json).not.toHaveBeenCalledWith({
      ok: true
    });
    expect(context.reportUnresolved)
      .toHaveBeenCalledOnce();
  });

  it("rejects invalid operation results", async () => {
    const context = setup();

    await context.invoke(
      "invalid-result",
      async () => ({
        status: 99,
        body: { ok: true }
      })
    );

    expect(context.ownership()).toBe("UNRESOLVED");
    expect(context.durableCompletion)
      .not.toHaveBeenCalled();
    expect(context.status).toHaveBeenCalledWith(503);
  });

  it("rejects a second execution after completion", async () => {
    const context = setup();
    const operation = vi.fn(async () => ({
      status: 200,
      body: { ok: true }
    }));

    await context.invoke(
      "first-execution",
      operation
    );

    expect(context.ownership())
      .toBe("COMPLETED_CONFIRMED");

    await context.invoke(
      "second-execution",
      operation
    );

    expect(operation).toHaveBeenCalledOnce();
    expect(context.durableCompletion)
      .toHaveBeenCalledOnce();
    expect(context.reportUnresolved)
      .toHaveBeenCalledOnce();
  });

  it("keeps concurrent admissions isolated", async () => {
    const gate = deferred();

    const first = setup(() => gate.promise);
    const second = setup();

    const firstPending = first.invoke(
      "concurrent-first",
      async () => ({
        status: 200,
        body: { admission: "first" }
      })
    );

    await vi.waitFor(() => {
      expect(first.durableCompletion)
        .toHaveBeenCalledOnce();
    });

    await second.invoke(
      "concurrent-second",
      async () => ({
        status: 200,
        body: { admission: "second" }
      })
    );

    expect(second.ownership())
      .toBe("COMPLETED_CONFIRMED");

    expect(first.ownership())
      .not.toBe("COMPLETED_CONFIRMED");

    expect(first.json).not.toHaveBeenCalled();

    gate.resolve();
    await firstPending;

    expect(first.ownership())
      .toBe("COMPLETED_CONFIRMED");

    expect(first.json).toHaveBeenCalledWith({
      admission: "first"
    });

    expect(second.json).toHaveBeenCalledWith({
      admission: "second"
    });
  });
});