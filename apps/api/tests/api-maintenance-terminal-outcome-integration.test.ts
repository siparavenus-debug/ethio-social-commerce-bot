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
  ApiMaintenanceTerminalOutcome
} from "../src/services/api-maintenance-terminal-outcome.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup(
  completionOperation: () => Promise<void> =
    async () => {}
) {
  const admissionId =
    `terminal-integration-${++sequence}`;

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
    vi.fn(completionOperation);

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as
        ApiMaintenanceHeartbeatScheduler,
      durableCompletion
    );

  const execution =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      completion
    );

  const terminal =
    new ApiMaintenanceTerminalOutcome(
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
    scheduler,
    durableCompletion,
    terminal,
    request
  };
}

function definitive(
  operationSettled = true,
  downstreamNotStarted = true
) {
  return {
    kind: "DEFINITIVE_REJECTION" as const,
    status: 429,
    body: { error: "Rate limited" },
    evidence: {
      operationSettled,
      downstreamNotStarted
    }
  };
}

function ownership(
  context: ReturnType<typeof setup>
) {
  return context.coordinator.getOwnership(
    context.admissionId
  ).state;
}

describe("maintenance terminal lifecycle — B2-B2-E2", () => {
  it("confirms completion before returning definitive rejection", async () => {
    const context = setup();

    const result = await context.terminal.execute(
      context.request,
      "terminal-rate-limit",
      async () => definitive()
    );

    expect(result).toEqual({
      status: 429,
      body: { error: "Rate limited" }
    });

    expect(context.durableCompletion)
      .toHaveBeenCalledOnce();

    expect(ownership(context))
      .toBe("COMPLETED_CONFIRMED");

    const snapshot =
      context.attachment.settlement.snapshot();

    expect(snapshot.registrationClosed).toBe(true);
    expect(snapshot.outcome).toBe("FAILED");
    expect(snapshot.pendingWorkCount).toBe(0);
  });

  it("does not return while durable completion is pending", async () => {
    let release!: () => void;

    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const context = setup(async () => {
      await pending;
    });

    let returned = false;

    const execution = context.terminal.execute(
      context.request,
      "terminal-delayed",
      async () => definitive()
    ).then((result) => {
      returned = true;
      return result;
    });

    await vi.waitFor(() => {
      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();
    });

    expect(returned).toBe(false);
    expect(ownership(context))
      .not.toBe("COMPLETED_CONFIRMED");

    release();

    const result = await execution;

    expect(result.status).toBe(429);
    expect(returned).toBe(true);
    expect(ownership(context))
      .toBe("COMPLETED_CONFIRMED");
  });

  it("marks uncertain durable completion unresolved", async () => {
    const context = setup(async () => {
      throw new Error("Durable completion uncertain");
    });

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-uncertain",
        async () => definitive()
      )
    ).rejects.toThrow();

    expect(ownership(context))
      .toBe("UNRESOLVED");

    expect(context.durableCompletion)
      .toHaveBeenCalledOnce();
  });

  it("rejects false settlement evidence", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-false-evidence",
        async () => definitive(false, true)
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );

    expect(ownership(context))
      .toBe("UNRESOLVED");

    expect(context.durableCompletion)
      .not.toHaveBeenCalled();
  });

  it("rejects missing downstream isolation evidence", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-downstream-uncertain",
        async () => definitive(true, false)
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );

    expect(ownership(context))
      .toBe("UNRESOLVED");

    expect(context.durableCompletion)
      .not.toHaveBeenCalled();
  });

  it("does not complete an explicitly unresolved outcome", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-unresolved",
        async () => ({
          kind: "UNRESOLVED" as const
        })
      )
    ).rejects.toThrow(
      "Maintenance terminal outcome is unresolved."
    );

    expect(ownership(context))
      .toBe("UNRESOLVED");

    expect(context.durableCompletion)
      .not.toHaveBeenCalled();
  });

  it("prevents duplicate terminal completion", async () => {
    const context = setup();

    await context.terminal.execute(
      context.request,
      "terminal-duplicate",
      async () => definitive()
    );

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-duplicate",
        async () => definitive()
      )
    ).rejects.toThrow();

    expect(context.durableCompletion)
      .toHaveBeenCalledOnce();

    expect(ownership(context))
      .toBe("COMPLETED_CONFIRMED");
  });

  it("isolates concurrent terminal admissions", async () => {
    const first = setup();
    const second = setup();

    const [firstResult, secondResult] =
      await Promise.all([
        first.terminal.execute(
          first.request,
          "first-terminal",
          async () => definitive()
        ),
        second.terminal.execute(
          second.request,
          "second-terminal",
          async () => definitive()
        )
      ]);

    expect(firstResult.status).toBe(429);
    expect(secondResult.status).toBe(429);

    expect(ownership(first))
      .toBe("COMPLETED_CONFIRMED");

    expect(ownership(second))
      .toBe("COMPLETED_CONFIRMED");

    expect(first.durableCompletion)
      .toHaveBeenCalledOnce();

    expect(second.durableCompletion)
      .toHaveBeenCalledOnce();
  });

  it("marks operation exceptions unresolved", async () => {
    const context = setup();

    await expect(
      context.terminal.execute(
        context.request,
        "terminal-operation-error",
        async () => {
          throw new Error("Unknown terminal outcome");
        }
      )
    ).rejects.toThrow("Unknown terminal outcome");

    expect(ownership(context))
      .toBe("UNRESOLVED");

    expect(context.durableCompletion)
      .not.toHaveBeenCalled();
  });
});
