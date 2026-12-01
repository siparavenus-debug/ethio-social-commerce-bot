import { describe, expect, it, vi } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

function createCoordinator() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({
    admissionId: "admission-1",
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  });

  return coordinator;
}

describe("ApiMaintenanceCoordinator — I4-B2 serialization", () => {
  it("rejects heartbeat after completion reservation without invoking M2", async () => {
    const coordinator = createCoordinator();

    const releaseCompletion =
      coordinator.operationGate.beginCompletion("admission-1");

    const heartbeatOperation = vi.fn(
      async () => new Date(Date.now() + 60_000)
    );

    await expect(
      coordinator.heartbeatAdmission(
        "admission-1",
        heartbeatOperation
      )
    ).rejects.toThrow(
      "Maintenance admission is reserved for completion."
    );

    expect(heartbeatOperation).not.toHaveBeenCalled();

    releaseCompletion();

    expect(
      coordinator.operationGate.isCompletionReserved("admission-1")
    ).toBe(true);
  });

  it("rejects completion while heartbeat remains in flight", async () => {
    const coordinator = createCoordinator();

    let resolveHeartbeat!: (value: Date) => void;

    const heartbeatOperation = vi.fn(
      () => new Promise<Date>((resolve) => {
        resolveHeartbeat = resolve;
      })
    );

    const heartbeatPromise =
      coordinator.heartbeatAdmission(
        "admission-1",
        heartbeatOperation
      );

    expect(
      coordinator.operationGate.hasActiveOperation("admission-1")
    ).toBe(true);

    expect(() =>
      coordinator.operationGate.beginCompletion("admission-1")
    ).toThrow(
      "Maintenance admission has an active operation."
    );

    expect(
      coordinator.operationGate.isCompletionReserved("admission-1")
    ).toBe(false);

    resolveHeartbeat(new Date(Date.now() + 60_000));

    await expect(heartbeatPromise).resolves.toBeInstanceOf(Date);
  });

  it("retains gate ownership until heartbeat promise settles", async () => {
    const coordinator = createCoordinator();

    let resolveHeartbeat!: (value: Date) => void;

    const heartbeatOperation = vi.fn(
      () => new Promise<Date>((resolve) => {
        resolveHeartbeat = resolve;
      })
    );

    const heartbeatPromise =
      coordinator.heartbeatAdmission(
        "admission-1",
        heartbeatOperation
      );

    expect(
      coordinator.operationGate.hasActiveOperation("admission-1")
    ).toBe(true);

    expect(
      coordinator.isHeartbeatInFlight("admission-1")
    ).toBe(true);

    resolveHeartbeat(new Date(Date.now() + 60_000));

    await heartbeatPromise;

    expect(
      coordinator.operationGate.hasActiveOperation("admission-1")
    ).toBe(false);

    expect(
      coordinator.isHeartbeatInFlight("admission-1")
    ).toBe(false);
  });

  it("preserves unresolved state after heartbeat failure", async () => {
    const coordinator = createCoordinator();

    const heartbeatOperation = vi.fn(
      async (): Promise<Date> => {
        throw new Error("Uncertain database response");
      }
    );

    await expect(
      coordinator.heartbeatAdmission(
        "admission-1",
        heartbeatOperation
      )
    ).rejects.toThrow(
      "Maintenance heartbeat outcome is unresolved."
    );

    expect(
      coordinator.getOwnership("admission-1").state
    ).toBe("UNRESOLVED");

    expect(
      coordinator.operationGate.hasActiveOperation("admission-1")
    ).toBe(false);

    await expect(
      coordinator.heartbeatAdmission(
        "admission-1",
        heartbeatOperation
      )
    ).rejects.toThrow(
      "Maintenance admission is not eligible for heartbeat."
    );

    expect(heartbeatOperation).toHaveBeenCalledTimes(1);
  });
});
