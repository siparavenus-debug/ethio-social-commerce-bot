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
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

import {
  ApiMaintenanceRequestWork
} from "../src/services/api-maintenance-request-work.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION = {
  admissionId: "request-work-1",
  admittedGeneration: 1,
  admissionCapability: "a".repeat(64)
};

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({ ...ADMISSION });
  coordinator.markProcessing(ADMISSION.admissionId);

  const settlement =
    new ApiMaintenanceApplicationSettlement(
      ADMISSION.admissionId
    );

  const work =
    new ApiMaintenanceRequestWork(
      coordinator,
      settlement
    );

  return {
    coordinator,
    settlement,
    work
  };
}

describe("maintenance request-owned work", () => {
  it("registers and settles explicit work", () => {
    const context = setup();

    context.work.register("work-1");

    expect(context.work.snapshot().pendingWorkCount)
      .toBe(1);

    context.work.settle("work-1");

    expect(context.work.snapshot().pendingWorkCount)
      .toBe(0);

    expect(context.work.snapshot().settledWorkCount)
      .toBe(1);
  });

  it("tracks successful asynchronous work", async () => {
    const context = setup();

    const result = await context.work.track(
      "work-1",
      async () => "completed"
    );

    expect(result).toBe("completed");

    expect(context.work.snapshot().settledWorkCount)
      .toBe(1);
  });

  it("accounts for rejected asynchronous work", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("Operation failed");
      })
    ).rejects.toThrow("Operation failed");

    expect(context.work.snapshot().pendingWorkCount)
      .toBe(0);

    expect(context.work.snapshot().settledWorkCount)
      .toBe(1);

    expect(context.settlement.isApplicationSettled())
      .toBe(false);
  });

  it("blocks settlement while asynchronous work remains pending", async () => {
    const context = setup();

    let release!: () => void;

    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });

    const operation = context.work.track(
      "work-1",
      () => pending
    );

    context.work.closeRegistration();

    expect(() => {
      context.work.signalApplicationSettled("SUCCEEDED");
    }).toThrow("Application work remains outstanding.");

    release();
    await operation;

    const snapshot =
      context.work.signalApplicationSettled("SUCCEEDED");

    expect(snapshot.outcome).toBe("SUCCEEDED");
  });

  it("rejects duplicate work registration", () => {
    const context = setup();

    context.work.register("work-1");

    expect(() => {
      context.work.register("work-1");
    }).toThrow("Application work identity already exists.");
  });

  it("rejects new work after explicit settlement", () => {
    const context = setup();

    context.work.closeRegistration();
    context.work.signalApplicationSettled("SUCCEEDED");

    expect(() => {
      context.work.register("late-work");
    }).toThrow("Application settlement is already finalized.");
  });

  it("blocks new protected work after ownership becomes unresolved", () => {
    const context = setup();

    context.coordinator.markUnresolved(
      ADMISSION.admissionId
    );

    expect(() => {
      context.work.register("late-work");
    }).toThrow(
      "Maintenance admission is not eligible for protected execution."
    );
  });

  it("does not treat HTTP response completion as settlement", () => {
    const context = setup();

    context.work.register("background-work");

    // No response event can settle this work implicitly.
    expect(context.settlement.isApplicationSettled())
      .toBe(false);

    expect(context.work.snapshot().pendingWorkCount)
      .toBe(1);
  });

  it("requires an explicit outcome after all work settles", () => {
    const context = setup();

    context.work.register("work-1");
    context.work.settle("work-1");

    expect(context.settlement.isApplicationSettled())
      .toBe(false);

    context.work.closeRegistration();

    const snapshot =
      context.work.signalApplicationSettled("FAILED");

    expect(snapshot.outcome).toBe("FAILED");
  });

  it("does not execute an operation if work registration fails", async () => {
    const context = setup();

    context.coordinator.markUnresolved(
      ADMISSION.admissionId
    );

    const operation = vi.fn(async () => "unsafe");

    await expect(
      context.work.track("work-1", operation)
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();
  });
});

