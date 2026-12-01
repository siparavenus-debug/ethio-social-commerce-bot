import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";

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
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";

import {
  ApiMaintenanceExpressBridge
} from "../src/services/api-maintenance-express-bridge.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup() {
  const admissionId =
    `express-bridge-integration-${++sequence}`;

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

  const completionOperation =
    vi.fn(async () => {});

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler,
      completionOperation
    );

  const execution =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      completion
    );

  const bridge =
    new ApiMaintenanceExpressBridge(
      execution
    );

  const request = {} as Request;

  bindMaintenanceRequestContext(
    request,
    createMaintenanceRequestContext(
      coordinator,
      attachment
    )
  );

  return {
    admissionId,
    coordinator,
    attachment,
    completion,
    completionOperation,
    bridge,
    request
  };
}

describe("maintenance Express bridge real lifecycle — B2-B2-C", () => {
  it("preserves ownership after qualified continuation", async () => {
    const context = setup();

    await context.bridge.execute(
      context.request,
      "middleware-one",
      async (_request, next) => {
        next();
      }
    );

    context.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );

    const snapshot =
      context.attachment.settlement.snapshot();

    expect(snapshot.registrationClosed).toBe(false);
    expect(snapshot.pendingWorkCount).toBe(0);
    expect(snapshot.settledWorkCount).toBe(1);

    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("tracks distinct sequential middleware work", async () => {
    const context = setup();

    for (const workId of [
      "json-boundary",
      "general-limit-boundary",
      "login-limit-boundary"
    ]) {
      await context.bridge.execute(
        context.request,
        workId,
        async (_request, next) => {
          next();
        }
      );
    }

    const snapshot =
      context.attachment.settlement.snapshot();

    expect(snapshot.pendingWorkCount).toBe(0);
    expect(snapshot.settledWorkCount).toBe(3);
    expect(snapshot.registrationClosed).toBe(false);

    context.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );
  });

  it("marks next(error) unresolved", async () => {
    const context = setup();

    await expect(
      context.bridge.execute(
        context.request,
        "middleware-error",
        async (_request, next) => {
          next(new Error("Middleware rejected"));
        }
      )
    ).rejects.toThrow("Middleware rejected");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("marks rejected middleware promises unresolved", async () => {
    const context = setup();

    await expect(
      context.bridge.execute(
        context.request,
        "middleware-rejection",
        async () => {
          throw new Error("Async rejection");
        }
      )
    ).rejects.toThrow("Async rejection");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("fails closed without next", async () => {
    const context = setup();

    await expect(
      context.bridge.execute(
        context.request,
        "missing-next",
        async () => {}
      )
    ).rejects.toThrow(
      "Maintenance middleware did not confirm continuation."
    );

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("fails closed on duplicate next", async () => {
    const context = setup();

    await expect(
      context.bridge.execute(
        context.request,
        "duplicate-next",
        async (_request, next) => {
          next();
          next();
        }
      )
    ).rejects.toThrow(
      "Maintenance middleware called next more than once."
    );

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("fails closed when middleware rejects after next", async () => {
    const context = setup();

    await expect(
      context.bridge.execute(
        context.request,
        "late-rejection",
        async (_request, next) => {
          next();
          throw new Error("Late failure");
        }
      )
    ).rejects.toThrow("Late failure");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("requires explicit settlement and durable completion", async () => {
    const context = setup();

    await context.bridge.execute(
      context.request,
      "middleware-one",
      async (_request, next) => {
        next();
      }
    );

    expect(context.completionOperation)
      .not.toHaveBeenCalled();

    const settlement =
      context.attachment.settlement;

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    await context.completion.complete(
      context.admissionId
    );

    expect(context.completionOperation)
      .toHaveBeenCalledOnce();

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("isolates concurrent admissions", async () => {
    const first = setup();
    const second = setup();

    await Promise.all([
      first.bridge.execute(
        first.request,
        "first-middleware",
        async (_request, next) => {
          next();
        }
      ),
      second.bridge.execute(
        second.request,
        "second-middleware",
        async (_request, next) => {
          next();
        }
      )
    ]);

    expect(
      first.attachment.settlement.snapshot()
        .settledWorkCount
    ).toBe(1);

    expect(
      second.attachment.settlement.snapshot()
        .settledWorkCount
    ).toBe(1);

    expect(first.completionOperation)
      .not.toHaveBeenCalled();

    expect(second.completionOperation)
      .not.toHaveBeenCalled();
  });
});
