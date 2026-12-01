import { describe, expect, it, vi } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

const ADMISSION_ID = "admission-1";
const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";
const CAPABILITY = "a".repeat(64);

function setup() {
  const coordinator = new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({
    admissionId: ADMISSION_ID,
    admittedGeneration: 1,
    admissionCapability: CAPABILITY
  });

  const settlement =
    new ApiMaintenanceApplicationSettlement(ADMISSION_ID);

  const completion = vi.fn(async () => undefined);

  return { coordinator, settlement, completion };
}

describe("Maintenance completion lifecycle — I4-D", () => {
  it("rejects completion without application settlement", async () => {
    const { coordinator, settlement, completion } = setup();

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow("Application settlement is not confirmed.");

    expect(completion).not.toHaveBeenCalled();
    expect(coordinator.getOwnership(ADMISSION_ID).state).toBe("OWNED");
  });

  it("rejects pending work without invoking M2", async () => {
    const { coordinator, settlement, completion } = setup();

    settlement.registerWork("work-1");

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow("Application settlement is not confirmed.");

    expect(completion).not.toHaveBeenCalled();
  });

  it("rejects settlement identity mismatch", async () => {
    const { coordinator, completion } = setup();

    const other = new ApiMaintenanceApplicationSettlement("other");
    other.closeRegistration();
    other.signalApplicationSettled("SUCCEEDED");

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, other, completion)
    ).rejects.toThrow("Application settlement admission identity mismatch.");

    expect(completion).not.toHaveBeenCalled();
  });

  it("accepts FAILED application outcome after work settles", async () => {
    const { coordinator, settlement, completion } = setup();

    settlement.registerWork("work-1");
    settlement.settleWork("work-1");
    settlement.closeRegistration();
    settlement.signalApplicationSettled("FAILED");

    const result = await coordinator.completeAdmission(
      ADMISSION_ID, settlement, completion
    );

    expect(result.state).toBe("COMPLETED_CONFIRMED");
    expect(completion).toHaveBeenCalledExactlyOnceWith(
      ADMISSION_ID, CAPABILITY
    );
  });

  it("rejects completion during an active heartbeat", async () => {
    const { coordinator, settlement, completion } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    let resolveHeartbeat!: (value: Date) => void;

    const heartbeat = coordinator.heartbeatAdmission(
      ADMISSION_ID,
      () => new Promise<Date>((resolve) => {
        resolveHeartbeat = resolve;
      })
    );

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow("Maintenance admission has an active operation.");

    expect(completion).not.toHaveBeenCalled();
    expect(coordinator.operationGate.isCompletionReserved(ADMISSION_ID))
      .toBe(false);

    resolveHeartbeat(new Date(Date.now() + 60_000));
    await heartbeat;
  });

  it("rejects expired lease without invoking M2", async () => {
    vi.useFakeTimers();

    try {
      const { coordinator, settlement, completion } = setup();

      settlement.closeRegistration();
      settlement.signalApplicationSettled("SUCCEEDED");

      vi.advanceTimersByTime(61_000);

      await expect(
        coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
      ).rejects.toThrow("Maintenance admission lease is no longer safe.");

      expect(completion).not.toHaveBeenCalled();
      expect(coordinator.getOwnership(ADMISSION_ID).state)
        .toBe("UNRESOLVED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("confirms completion only after M2 resolves", async () => {
    const { coordinator, settlement } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    let resolveCompletion!: () => void;

    const completion = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      })
    );

    const pending = coordinator.completeAdmission(
      ADMISSION_ID, settlement, completion
    );

    expect(coordinator.getOwnership(ADMISSION_ID).state).toBe("SETTLING");
    expect(coordinator.operationGate.hasActiveOperation(ADMISSION_ID))
      .toBe(true);

    resolveCompletion();

    const result = await pending;

    expect(result.state).toBe("COMPLETED_CONFIRMED");
    expect(coordinator.operationGate.hasActiveOperation(ADMISSION_ID))
      .toBe(false);
    expect(completion).toHaveBeenCalledTimes(1);
  });

  it("preserves unresolved outcome without retry", async () => {
    const { coordinator, settlement } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    const completion = vi.fn(async (): Promise<void> => {
      throw new Error("Uncertain database response");
    });

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(coordinator.getOwnership(ADMISSION_ID).state)
      .toBe("UNRESOLVED");

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow(
      "Maintenance admission is not eligible for completion."
    );

    expect(completion).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate completion", async () => {
    const { coordinator, settlement, completion } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    await coordinator.completeAdmission(
      ADMISSION_ID, settlement, completion
    );

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow(
      "Maintenance admission is not eligible for completion."
    );

    expect(completion).toHaveBeenCalledTimes(1);
  });

  it("rejects concurrent completion attempts", async () => {
    const { coordinator, settlement } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    let resolveCompletion!: () => void;

    const completion = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      })
    );

    const first = coordinator.completeAdmission(
      ADMISSION_ID, settlement, completion
    );

    await expect(
      coordinator.completeAdmission(ADMISSION_ID, settlement, completion)
    ).rejects.toThrow(
      "Maintenance admission is not eligible for completion."
    );

    expect(completion).toHaveBeenCalledTimes(1);

    resolveCompletion();
    await first;
  });

  it("does not confirm completion after ownership becomes unresolved", async () => {
    const { coordinator, settlement } = setup();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    let resolveCompletion!: () => void;

    const completion = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveCompletion = resolve;
      })
    );

    const pending = coordinator.completeAdmission(
      ADMISSION_ID, settlement, completion
    );

    coordinator.markUnresolved(ADMISSION_ID);
    resolveCompletion();

    await expect(pending).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(coordinator.getOwnership(ADMISSION_ID).state)
      .toBe("UNRESOLVED");
  });
  it("rejects confirmation when lease expires during M2 completion", async () => {
    vi.useFakeTimers();

    try {
      const { coordinator, settlement } = setup();

      settlement.closeRegistration();
      settlement.signalApplicationSettled("SUCCEEDED");

      let resolveCompletion!: () => void;

      const completion = vi.fn(
        () => new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        })
      );

      const pending = coordinator.completeAdmission(
        ADMISSION_ID,
        settlement,
        completion
      );

      expect(coordinator.getOwnership(ADMISSION_ID).state)
        .toBe("SETTLING");

      expect(completion).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(61_000);

      resolveCompletion();

      await expect(pending).rejects.toThrow(
        "Maintenance durable completion outcome is unresolved."
      );

      expect(coordinator.getOwnership(ADMISSION_ID).state)
        .toBe("UNRESOLVED");

      expect(coordinator.operationGate.isCompletionReserved(ADMISSION_ID))
        .toBe(true);

      expect(coordinator.operationGate.hasActiveOperation(ADMISSION_ID))
        .toBe(false);

      expect(completion).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

});

