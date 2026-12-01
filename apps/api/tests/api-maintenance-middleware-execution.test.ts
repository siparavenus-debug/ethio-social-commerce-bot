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

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup() {
  const admissionId =
    `middleware-execution-${++sequence}`;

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

  const attachment =
    attachments.attach(admissionId);

  const completionOperation =
    vi.fn(async () => {});

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
      completionOperation
    );

  const adapter =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      completion
    );

  function makeRequest(bind = true): Request {
    const request = {} as Request;

    if (bind) {
      bindMaintenanceRequestContext(
        request,
        createMaintenanceRequestContext(
          coordinator,
          attachment
        )
      );
    }

    return request;
  }

  return {
    admissionId,
    coordinator,
    attachment,
    completionOperation,
    adapter,
    makeRequest
  };
}

describe("maintenance middleware execution — B2-B1", () => {
  it("rejects missing context before executing middleware", async () => {
    const context = setup();
    const operation = vi.fn(async () => ({
      kind: "CONTINUE" as const
    }));

    await expect(
      context.adapter.execute(
        context.makeRequest(false),
        "middleware-boundary",
        operation
      )
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();
    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("continues without closing application settlement", async () => {
    const context = setup();

    const outcome = await context.adapter.execute(
      context.makeRequest(),
        "middleware-boundary",
      async () => ({ kind: "CONTINUE" })
    );

    expect(outcome.kind).toBe("CONTINUE");

    expect(
      context.attachment.settlement.snapshot()
        .registrationClosed
    ).toBe(false);

    expect(context.completionOperation)
      .not.toHaveBeenCalled();

    context.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );
  });

  it("confirms durable completion for definitive rejection", async () => {
    const context = setup();

    const outcome = await context.adapter.execute(
      context.makeRequest(),
        "middleware-boundary",
      async () => ({
        kind: "DEFINITIVE_REJECTION",
        status: 429,
        body: { error: "Too many requests" }
      })
    );

    expect(outcome).toEqual({
      kind: "DEFINITIVE_REJECTION",
      status: 429,
      body: { error: "Too many requests" }
    });

    expect(context.completionOperation)
      .toHaveBeenCalledTimes(1);

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("does not release rejection before durable completion", async () => {
    const context = setup();

    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    context.completionOperation.mockImplementationOnce(
      async () => {
        await gate;
      }
    );

    const pending = context.adapter.execute(
      context.makeRequest(),
        "middleware-boundary",
      async () => ({
        kind: "DEFINITIVE_REJECTION",
        status: 400,
        body: { error: "Invalid JSON" }
      })
    );

    try {
      await vi.waitFor(() => {
        expect(context.completionOperation)
          .toHaveBeenCalledTimes(1);
      });

      let completed = false;

      void pending.then(
        () => { completed = true; },
        () => { completed = true; }
      );

      await Promise.resolve();

      expect(completed).toBe(false);
    } finally {
      release();
    }

    await expect(pending).resolves.toMatchObject({
      kind: "DEFINITIVE_REJECTION",
      status: 400
    });
  });

  it("marks explicit unresolved outcome without completion", async () => {
    const context = setup();

    const outcome = await context.adapter.execute(
      context.makeRequest(),
        "middleware-boundary",
      async () => ({ kind: "UNRESOLVED" })
    );

    expect(outcome.kind).toBe("UNRESOLVED");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("fences middleware operation exceptions", async () => {
    const context = setup();

    await expect(
      context.adapter.execute(
        context.makeRequest(),
        "middleware-boundary",
        async () => {
          throw new Error("Middleware outcome uncertain");
        }
      )
    ).rejects.toThrow("Middleware outcome uncertain");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("fails closed for unknown middleware outcomes", async () => {
    const context = setup();

    await expect(
      context.adapter.execute(
        context.makeRequest(),
        "middleware-boundary",
        async () => ({
          kind: "UNKNOWN"
        } as never)
      )
    ).rejects.toThrow(
      "Unknown maintenance middleware outcome."
    );

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.completionOperation)
      .not.toHaveBeenCalled();
  });

  it("does not confirm uncertain durable completion", async () => {
    const context = setup();

    context.completionOperation.mockRejectedValueOnce(
      new Error("Durable completion uncertain")
    );

    await expect(
      context.adapter.execute(
        context.makeRequest(),
        "middleware-boundary",
        async () => ({
          kind: "DEFINITIVE_REJECTION",
          status: 429,
          body: { error: "Too many requests" }
        })
      )
    ).rejects.toThrow("Maintenance durable completion outcome is unresolved.");

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });

  it("prevents duplicate middleware execution after completion", async () => {
    const context = setup();
    const request = context.makeRequest();

    const operation = vi.fn(async () => ({
      kind: "DEFINITIVE_REJECTION" as const,
      status: 429,
      body: { error: "Too many requests" }
    }));

    await context.adapter.execute(
      request,
      "middleware-boundary",
      operation
    );

    await expect(
      context.adapter.execute(
        request,
      "middleware-boundary",
        operation
      )
    ).rejects.toThrow();

    expect(operation).toHaveBeenCalledTimes(1);
    expect(context.completionOperation)
      .toHaveBeenCalledTimes(1);
  });

  it("isolates concurrent admissions", async () => {
    const first = setup();
    const second = setup();

    const [firstOutcome, secondOutcome] =
      await Promise.all([
        first.adapter.execute(
          first.makeRequest(),
        "middleware-boundary",
          async () => ({
            kind: "DEFINITIVE_REJECTION" as const,
            status: 400,
            body: { error: "Invalid request" }
          })
        ),
        second.adapter.execute(
          second.makeRequest(),
        "middleware-boundary",
          async () => ({
            kind: "CONTINUE" as const
          })
        )
      ]);

    expect(firstOutcome.kind)
      .toBe("DEFINITIVE_REJECTION");

    expect(secondOutcome.kind)
      .toBe("CONTINUE");

    expect(
      first.coordinator.getOwnership(
        first.admissionId
      ).state
    ).toBe("COMPLETED_CONFIRMED");

    second.coordinator.assertProtectedExecutionEligible(
      second.admissionId
    );

    expect(second.completionOperation)
      .not.toHaveBeenCalled();
  });
  it("supports distinct sequential middleware boundaries", async () => {
    const context = setup();
    const request = context.makeRequest();

    for (const workId of [
      "json-parser",
      "general-rate-limiter",
      "login-rate-limiter"
    ]) {
      const outcome = await context.adapter.execute(
        request,
        workId,
        async () => ({ kind: "CONTINUE" })
      );

      expect(outcome.kind).toBe("CONTINUE");
    }

    expect(
      context.attachment.settlement.snapshot()
        .registrationClosed
    ).toBe(false);

    expect(context.completionOperation)
      .not.toHaveBeenCalled();

    context.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );
  });

  it("rejects duplicate middleware work IDs", async () => {
    const context = setup();
    const request = context.makeRequest();

    const operation = vi.fn(async () => ({
      kind: "CONTINUE" as const
    }));

    await context.adapter.execute(
      request,
      "json-parser",
      operation
    );

    await expect(
      context.adapter.execute(
        request,
        "json-parser",
        operation
      )
    ).rejects.toThrow();

    expect(operation).toHaveBeenCalledTimes(1);
    expect(context.completionOperation)
      .not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(
        context.admissionId
      ).state
    ).toBe("UNRESOLVED");
  });
});

