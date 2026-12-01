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
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup() {
  sequence += 1;

  const admissionId = `execution-${sequence}`;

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
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler
    );

  const attachment = attachments.attach(admissionId);

  const completionOperation = vi.fn(async () => {});

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
      completionOperation
    );

  const execution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const request = {} as Request;

  const requestContext =
    createMaintenanceRequestContext(
      coordinator,
      attachment
    );

  bindMaintenanceRequestContext(
    request,
    requestContext
  );

  return {
    admissionId,
    coordinator,
    scheduler,
    attachment,
    completionOperation,
    execution,
    request,
    requestContext
  };
}

describe("maintenance request execution — D2 Increment A", () => {
  it("completes successful bounded work", async () => {
    const context = setup();
    const operation = vi.fn(async () => "done");

    const result = await context.execution.execute(
      context.request,
      "work-1",
      operation,
      () => "UNRESOLVED"
    );

    expect(result).toEqual({
      value: "done",
      admissionId: context.admissionId
    });

    expect(operation).toHaveBeenCalledTimes(1);

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: "SUCCEEDED",
      registrationClosed: true,
      pendingWorkCount: 0,
      settledWorkCount: 1,
      unresolvedFailureCount: 0
    });

    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("COMPLETED_CONFIRMED");

    expect(context.scheduler.stop).toHaveBeenCalledWith(
      context.admissionId
    );
  });

  it("completes explicitly definitive failed work", async () => {
    const context = setup();
    const failure = new Error("Verified definitive failure");

    const operation = vi.fn(async () => {
      throw failure;
    });

    await expect(
      context.execution.execute(
        context.request,
        "failed-work",
        operation,
        () => "DEFINITIVE"
      )
    ).rejects.toBe(failure);

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: "FAILED",
      registrationClosed: true,
      pendingWorkCount: 0,
      unresolvedFailureCount: 1
    });

    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("fences uncertain work without durable completion", async () => {
    const context = setup();
    const failure = new Error("Uncertain operation outcome");

    await expect(
      context.execution.execute(
        context.request,
        "uncertain-work",
        async () => {
          throw failure;
        },
        () => "UNRESOLVED"
      )
    ).rejects.toBe(failure);

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: null,
      registrationClosed: false,
      pendingWorkCount: 0,
      unresolvedFailureCount: 1
    });

    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(() => {
      context.requestContext.work.register("late-work");
    }).toThrow();
  });

  it("fails closed when classification throws", async () => {
    const context = setup();
    const failure = new Error("Unknown operation outcome");

    await expect(
      context.execution.execute(
        context.request,
        "classifier-error",
        async () => {
          throw failure;
        },
        () => {
          throw new Error("Classifier unavailable");
        }
      )
    ).rejects.toBe(failure);

    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("fails closed for an invalid classification", async () => {
    const context = setup();

    await expect(
      context.execution.execute(
        context.request,
        "invalid-classification",
        async () => {
          throw new Error("Unknown");
        },
        () => "INVALID" as never
      )
    ).rejects.toThrow("Unknown");

    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("preserves unresolved ownership after uncertain completion", async () => {
    const context = setup();

    context.completionOperation.mockRejectedValueOnce(
      new Error("Database completion outcome unknown")
    );

    await expect(
      context.execution.execute(
        context.request,
        "completion-uncertain",
        async () => "done",
        () => "UNRESOLVED"
      )
    ).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: "SUCCEEDED",
      registrationClosed: true,
      pendingWorkCount: 0
    });

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.scheduler.stop).not.toHaveBeenCalled();
  });

  it("rejects missing request context before execution", async () => {
    const context = setup();
    const operation = vi.fn(async () => "unexpected");

    await expect(
      context.execution.execute(
        {} as Request,
        "missing-context",
        operation,
        () => "UNRESOLVED"
      )
    ).rejects.toThrow(
      "Maintenance request context is unavailable."
    );

    expect(operation).not.toHaveBeenCalled();
    expect(context.completionOperation).not.toHaveBeenCalled();
  });

  it("rejects duplicate execution without repeating work", async () => {
    const context = setup();

    await context.execution.execute(
      context.request,
      "first-work",
      async () => "done",
      () => "UNRESOLVED"
    );

    const secondOperation = vi.fn(async () => "unexpected");

    await expect(
      context.execution.execute(
        context.request,
        "second-work",
        secondOperation,
        () => "UNRESOLVED"
      )
    ).rejects.toThrow();

    expect(secondOperation).not.toHaveBeenCalled();
    expect(context.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("keeps concurrent request lifecycles independent", async () => {
    const first = setup();
    const second = setup();

    const [firstResult, secondResult] = await Promise.all([
      first.execution.execute(
        first.request,
        "first-work",
        async () => "first",
        () => "UNRESOLVED"
      ),
      second.execution.execute(
        second.request,
        "second-work",
        async () => "second",
        () => "UNRESOLVED"
      )
    ]);

    expect(firstResult.admissionId).not.toBe(
      secondResult.admissionId
    );

    expect(firstResult.value).toBe("first");
    expect(secondResult.value).toBe("second");

    expect(first.completionOperation).toHaveBeenCalledTimes(1);
    expect(second.completionOperation).toHaveBeenCalledTimes(1);

    expect(first.requestContext.work.snapshot().outcome)
      .toBe("SUCCEEDED");

    expect(second.requestContext.work.snapshot().outcome)
      .toBe("SUCCEEDED");
  });

  it("does not settle unregistered additional work", async () => {
    const context = setup();

    const extraOperation = vi.fn(async () => "extra");

    await context.execution.execute(
      context.request,
      "bounded-work",
      async () => "done",
      () => "UNRESOLVED"
    );

    expect(() => {
      context.requestContext.work.register("extra-work");
    }).toThrow();

    expect(extraOperation).not.toHaveBeenCalled();
  });
});
