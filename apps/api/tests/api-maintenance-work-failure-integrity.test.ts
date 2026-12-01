import { describe, expect, it } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

import {
  ApiMaintenanceRequestWork
} from "../src/services/api-maintenance-request-work.js";

const ADMISSION_ID = "failure-integrity-1";

function setup() {
  const coordinator = new ApiMaintenanceCoordinator(
    "123e4567-e89b-42d3-a456-426614174000"
  );

  coordinator.registerAdmission({
    admissionId: ADMISSION_ID,
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  });

  coordinator.markProcessing(ADMISSION_ID);

  const settlement =
    new ApiMaintenanceApplicationSettlement(ADMISSION_ID);

  const work = new ApiMaintenanceRequestWork(
    coordinator,
    settlement
  );

  return { coordinator, settlement, work };
}

describe("maintenance rejected-work outcome integrity", () => {
  it("records rejected tracked work without losing settlement accounting", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("operation rejected");
      })
    ).rejects.toThrow("operation rejected");

    const snapshot = context.work.snapshot();

    expect(snapshot.pendingWorkCount).toBe(0);
    expect(snapshot.settledWorkCount).toBe(1);
    expect(snapshot.unresolvedFailureCount).toBe(1);
  });

  it("rejects success when a caught operation failure remains unresolved", async () => {
    const context = setup();

    try {
      await context.work.track("work-1", async () => {
        throw new Error("operation rejected");
      });
    } catch {
      // Catching does not resolve the recorded failure.
    }

    context.work.closeRegistration();

    expect(() => {
      context.work.signalApplicationSettled("SUCCEEDED");
    }).toThrow(
      "Unresolved application work failures prevent success."
    );

    expect(context.work.snapshot().outcome).toBeNull();
  });

  it("permits explicit recovery followed by success", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("recoverable failure");
      })
    ).rejects.toThrow();

    context.work.resolveFailure("work-1");
    context.work.closeRegistration();

    const snapshot =
      context.work.signalApplicationSettled("SUCCEEDED");

    expect(snapshot.outcome).toBe("SUCCEEDED");
    expect(snapshot.unresolvedFailureCount).toBe(0);
  });

  it("rejects duplicate or nonexistent recovery", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("failure");
      })
    ).rejects.toThrow();

    context.work.resolveFailure("work-1");

    expect(() => {
      context.work.resolveFailure("work-1");
    }).toThrow();

    expect(() => {
      context.work.resolveFailure("missing-work");
    }).toThrow();
  });

  it("rejects recovery of pending work", () => {
    const context = setup();

    context.work.register("pending-work");

    expect(() => {
      context.work.resolveFailure("pending-work");
    }).toThrow();
  });

  it("blocks recovery after ownership becomes unresolved", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("failure");
      })
    ).rejects.toThrow();

    context.coordinator.markUnresolved(ADMISSION_ID);

    expect(() => {
      context.work.resolveFailure("work-1");
    }).toThrow(
      "Maintenance admission is not eligible for protected execution."
    );

    expect(context.work.snapshot().unresolvedFailureCount)
      .toBe(1);
  });

  it("allows explicit failed settlement with unresolved work failures", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("failure");
      })
    ).rejects.toThrow();

    context.work.closeRegistration();

    const snapshot =
      context.work.signalApplicationSettled("FAILED");

    expect(snapshot.outcome).toBe("FAILED");
    expect(snapshot.unresolvedFailureCount).toBe(1);
  });

  it("does not resolve failures merely by closing registration", async () => {
    const context = setup();

    await expect(
      context.work.track("work-1", async () => {
        throw new Error("failure");
      })
    ).rejects.toThrow();

    const snapshot = context.work.closeRegistration();

    expect(snapshot.registrationClosed).toBe(true);
    expect(snapshot.unresolvedFailureCount).toBe(1);
  });
});