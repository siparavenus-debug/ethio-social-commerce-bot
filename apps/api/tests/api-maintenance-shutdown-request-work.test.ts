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
  ApiMaintenanceShutdownControl
} from "../src/services/api-maintenance-shutdown-control.js";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

import {
  ApiMaintenanceRequestWork
} from "../src/services/api-maintenance-request-work.js";

const ADMISSION_ID =
  "11111111-1111-4111-8111-111111111111";

function setup() {
  let now = 0;

  const control =
    new ApiMaintenanceShutdownControl(() => now);

  const coordinator =
    new ApiMaintenanceCoordinator();

  coordinator.bindShutdownControl(control);

  coordinator.registerAdmission({
    admissionId: ADMISSION_ID,
    admittedGeneration: 0,
    admissionCapability: "a".repeat(64)
  });

  coordinator.markProcessing(ADMISSION_ID);

  const settlement =
    new ApiMaintenanceApplicationSettlement(
      ADMISSION_ID
    );

  const work =
    new ApiMaintenanceRequestWork(
      coordinator,
      settlement
    );

  function beginShutdown(): void {
    control.beginShutdown("SIGTERM");
  }

  function reachDeadline(): void {
    now = 20_000;
  }

  function closeAndFence(): void {
    control.closeProcessing();
    coordinator.fenceUnfinishedAdmissions();
  }

  return {
    control,
    coordinator,
    settlement,
    work,
    beginShutdown,
    reachDeadline,
    closeAndFence
  };
}

describe("shutdown request work execution lifecycle", () => {
  it("retains actual tracked execution across deadline fencing", async () => {
    const context = setup();

    let resolve!: (value: string) => void;

    const operation = vi.fn(
      () => new Promise<string>((done) => {
        resolve = done;
      })
    );

    const pending =
      context.work.track("work-1", operation);

    try {
      expect(operation).toHaveBeenCalledTimes(1);

      expect(
        context.coordinator
          .getActiveApplicationExecutionCount()
      ).toBe(1);

      expect(
        context.settlement.getPendingWorkCount()
      ).toBe(1);

      context.beginShutdown();
      context.reachDeadline();
      context.closeAndFence();

      expect(
        context.coordinator.getOwnership(
          ADMISSION_ID
        ).state
      ).toBe("UNRESOLVED");

      expect(
        context.coordinator
          .getActiveApplicationExecutionCount()
      ).toBe(1);

      expect(
        context.settlement.getPendingWorkCount()
      ).toBe(1);

      const prohibitedOperation = vi.fn(
        async () => "prohibited"
      );

      await expect(
        context.work.track(
          "work-2",
          prohibitedOperation
        )
      ).rejects.toThrow();

      expect(prohibitedOperation)
        .not.toHaveBeenCalled();

      expect(
        context.coordinator
          .getActiveApplicationExecutionCount()
      ).toBe(1);
    } finally {
      resolve("finished");
      await pending;
    }

    expect(
      context.coordinator
        .getActiveApplicationExecutionCount()
    ).toBe(0);

    expect(
      context.settlement.getPendingWorkCount()
    ).toBe(0);

    expect(
      context.coordinator.getOwnership(
        ADMISSION_ID
      ).state
    ).toBe("UNRESOLVED");

    expect(
      context.settlement.isApplicationSettled()
    ).toBe(false);
  });

  it("releases execution accounting after successful tracked work during grace", async () => {
    const context = setup();

    context.beginShutdown();

    const result = await context.work.track(
      "work-1",
      async () => {
        expect(
          context.coordinator
            .getActiveApplicationExecutionCount()
        ).toBe(1);

        return "success";
      }
    );

    expect(result).toBe("success");

    expect(
      context.coordinator
        .getActiveApplicationExecutionCount()
    ).toBe(0);

    expect(
      context.settlement.getPendingWorkCount()
    ).toBe(0);

    context.work.closeRegistration();

    context.work.signalApplicationSettled(
      "SUCCEEDED"
    );

    expect(
      context.settlement.isApplicationSettled()
    ).toBe(true);
  });

  it("releases execution accounting after tracked operation rejection", async () => {
    const context = setup();

    const failure =
      new Error("Synthetic application failure");

    await expect(
      context.work.track(
        "work-1",
        async () => {
          expect(
            context.coordinator
              .getActiveApplicationExecutionCount()
          ).toBe(1);

          throw failure;
        }
      )
    ).rejects.toBe(failure);

    expect(
      context.coordinator
        .getActiveApplicationExecutionCount()
    ).toBe(0);

    expect(
      context.settlement.getPendingWorkCount()
    ).toBe(0);

    context.work.closeRegistration();

    expect(() =>
      context.work.signalApplicationSettled(
        "SUCCEEDED"
      )
    ).toThrow();

    expect(
      context.settlement.isApplicationSettled()
    ).toBe(false);
  });

  it("releases execution accounting when work registration fails", async () => {
    const context = setup();

    context.work.register("duplicate-work");

    const operation = vi.fn(
      async () => "must not execute"
    );

    await expect(
      context.work.track(
        "duplicate-work",
        operation
      )
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();

    expect(
      context.coordinator
        .getActiveApplicationExecutionCount()
    ).toBe(0);

    expect(
      context.settlement.getPendingWorkCount()
    ).toBe(1);

    context.work.settle("duplicate-work");

    expect(
      context.settlement.getPendingWorkCount()
    ).toBe(0);
  });

  it("rejects explicit application settlement at the processing deadline", async () => {
    const context = setup();

    await context.work.track(
      "work-1",
      async () => undefined
    );

    context.work.closeRegistration();

    const before =
      context.settlement.snapshot();

    expect(context.settlement.isApplicationSettled())
      .toBe(false);

    context.beginShutdown();
    context.reachDeadline();

    expect(() =>
      context.work.signalApplicationSettled(
        "SUCCEEDED"
      )
    ).toThrow();

    expect(
      context.settlement.snapshot()
    ).toEqual(before);

    expect(
      context.coordinator.getOwnership(
        ADMISSION_ID
      ).state
    ).toBe("UNRESOLVED");

    expect(
      context.coordinator
        .getActiveApplicationExecutionCount()
    ).toBe(0);
  });

  it("rejects explicit failed settlement after ownership is fenced", async () => {
    const context = setup();

    context.work.closeRegistration();

    const before =
      context.settlement.snapshot();

    context.beginShutdown();
    context.closeAndFence();

    expect(() =>
      context.work.signalApplicationSettled(
        "FAILED"
      )
    ).toThrow();

    expect(
      context.settlement.snapshot()
    ).toEqual(before);

    expect(
      context.coordinator.getOwnership(
        ADMISSION_ID
      ).state
    ).toBe("UNRESOLVED");
  });
});
