import { describe, expect, it } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceOperationGate
} from "../src/services/api-maintenance-operation-gate.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

function register(
  coordinator: ApiMaintenanceCoordinator,
  admissionId: string
) {
  coordinator.registerAdmission({
    admissionId,
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  });
}

describe("M3 Step 550.10 drain observation interfaces", () => {
  it("reports zero counts for an empty coordinator", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    expect(coordinator.getActiveAdmissionCount())
      .toBe(0);

    expect(coordinator.getUnresolvedAdmissionCount())
      .toBe(0);
  });

  it("distinguishes active and unresolved ownership", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    register(coordinator, "first");
    register(coordinator, "second");

    coordinator.markProcessing("first");

    expect(coordinator.getActiveAdmissionCount())
      .toBe(2);

    expect(coordinator.getUnresolvedAdmissionCount())
      .toBe(0);

    coordinator.markUnresolved("first");

    expect(coordinator.getActiveAdmissionCount())
      .toBe(1);

    expect(coordinator.getUnresolvedAdmissionCount())
      .toBe(1);

    expect(coordinator.getOwnership("first").state)
      .toBe("UNRESOLVED");

    expect(coordinator.getOwnership("second").state)
      .toBe("OWNED");
  });

  it("does not mistake zero active admissions for a clean drain", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    register(coordinator, "first");
    register(coordinator, "second");

    coordinator.markUnresolved("first");
    coordinator.markUnresolved("second");

    expect(coordinator.getActiveAdmissionCount())
      .toBe(0);

    expect(coordinator.getUnresolvedAdmissionCount())
      .toBe(2);
  });

  it("observes active operations across separate admissions", () => {
    const gate = new ApiMaintenanceOperationGate();

    expect(gate.getActiveOperationCount()).toBe(0);

    const releaseHeartbeat =
      gate.beginHeartbeat("first");

    expect(gate.getActiveOperationCount()).toBe(1);

    const releaseCompletion =
      gate.beginCompletion("second");

    expect(gate.getActiveOperationCount()).toBe(2);

    releaseHeartbeat();

    expect(gate.getActiveOperationCount()).toBe(1);

    releaseCompletion();

    expect(gate.getActiveOperationCount()).toBe(0);

    expect(gate.isCompletionReserved("second"))
      .toBe(true);
  });

  it("preserves operation counts when overlapping work is rejected", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginHeartbeat("first");

    expect(() => gate.beginHeartbeat("first"))
      .toThrow();

    expect(() => gate.beginCompletion("first"))
      .toThrow();

    expect(gate.getActiveOperationCount()).toBe(1);

    release();

    expect(gate.getActiveOperationCount()).toBe(0);
  });

  it("does not count a completed operation reservation as active", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginCompletion("first");

    expect(gate.getActiveOperationCount()).toBe(1);

    release();

    expect(gate.getActiveOperationCount()).toBe(0);

    expect(gate.isCompletionReserved("first"))
      .toBe(true);

    expect(() => gate.beginHeartbeat("first"))
      .toThrow();

    expect(gate.getActiveOperationCount()).toBe(0);
  });
});
