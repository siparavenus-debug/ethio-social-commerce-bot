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

const A = "shutdown-completion-admission-a";
const B = "shutdown-completion-admission-b";

function deferred<T>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((res) => {
    resolve = res;
  });

  return { promise, resolve };
}

function setup() {
  let now = 0;

  const control =
    new ApiMaintenanceShutdownControl(() => now);

  const coordinator =
    new ApiMaintenanceCoordinator();

  coordinator.bindShutdownControl(control);

  function register(admissionId: string) {
    coordinator.registerAdmission({
      admissionId,
      admittedGeneration: 0,
      admissionCapability: "a".repeat(64)
    });

    coordinator.markProcessing(admissionId);

    return new ApiMaintenanceApplicationSettlement(
      admissionId
    );
  }

  const settlement = register(A);

  function settle(
    tracker = settlement
  ) {
    tracker.registerWork("work-1");
    tracker.settleWork("work-1");
    tracker.closeRegistration();
    tracker.signalApplicationSettled("SUCCEEDED");
  }

  function beginGrace() {
    control.beginShutdown("SIGTERM");
    now = 10_000;
  }

  function reachDeadline() {
    now = 20_000;
  }

  function closeAndFence() {
    control.closeProcessing();
    return coordinator.fenceUnfinishedAdmissions();
  }

  return {
    control,
    coordinator,
    settlement,
    register,
    settle,
    beginGrace,
    reachDeadline,
    closeAndFence
  };
}

describe("shutdown application settlement and completion", () => {
  it("E14 permits explicitly settled work to complete during grace", async () => {
    const h = setup();

    h.settlement.registerWork("work-1");

    h.beginGrace();

    h.settlement.settleWork("work-1");
    h.settlement.closeRegistration();
    h.settlement.signalApplicationSettled("SUCCEEDED");

    const operation = vi.fn(async () => {});

    const result =
      await h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      );

    expect(result.state)
      .toBe("COMPLETED_CONFIRMED");

    expect(operation).toHaveBeenCalledTimes(1);

    expect(operation).toHaveBeenCalledWith(
      A,
      "a".repeat(64)
    );

    expect(h.coordinator.getActiveAdmissionCount())
      .toBe(0);

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);
  });

  it("E15 denies completion while application work remains pending", async () => {
    const h = setup();

    h.settlement.registerWork("pending-work");
    h.settlement.closeRegistration();

    h.beginGrace();

    const operation = vi.fn(async () => {});

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(operation).not.toHaveBeenCalled();

    expect(h.settlement.isApplicationSettled())
      .toBe(false);

    expect(h.settlement.snapshot().pendingWorkCount)
      .toBe(1);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("PROCESSING");
  });

  it("E16 denies completion without explicit application settlement", async () => {
    const h = setup();

    h.settlement.registerWork("work-1");
    h.settlement.settleWork("work-1");
    h.settlement.closeRegistration();

    h.beginGrace();

    expect(h.settlement.snapshot().pendingWorkCount)
      .toBe(0);

    expect(h.settlement.isApplicationSettled())
      .toBe(false);

    const operation = vi.fn(async () => {});

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(operation).not.toHaveBeenCalled();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("PROCESSING");
  });

  it("E17 denies new completion at the processing deadline", async () => {
    const h = setup();

    h.settle();
    h.beginGrace();
    h.reachDeadline();

    const operation = vi.fn(async () => {});

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);

    expect(h.settlement.isApplicationSettled())
      .toBe(true);
  });

  it("E18 preserves outstanding completion accounting after fencing", async () => {
    const h = setup();

    h.settle();
    h.beginGrace();

    const pending = deferred<void>();

    const operation = vi.fn(() => pending.promise);

    const result = h.coordinator
      .completeAdmission(A, h.settlement, operation)
      .then(
        () => "CONFIRMED",
        () => "REJECTED"
      );

    try {
      expect(operation).toHaveBeenCalledTimes(1);

      expect(h.coordinator.getOwnership(A).state)
        .toBe("SETTLING");

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(1);

      h.reachDeadline();

      expect(h.closeAndFence()).toHaveLength(1);

      expect(h.coordinator.getOwnership(A).state)
        .toBe("UNRESOLVED");

      expect(h.coordinator.getActiveAdmissionCount())
        .toBe(0);

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(1);
    } finally {
      pending.resolve(undefined);
      await result;
    }

    expect(await result).toBe("REJECTED");

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");
  });

  it("E19 rejects late successful completion even before explicit bulk fencing", async () => {
    const h = setup();

    h.settle();
    h.beginGrace();

    const pending = deferred<void>();

    const operation = vi.fn(() => pending.promise);

    const result = h.coordinator
      .completeAdmission(A, h.settlement, operation)
      .then(
        () => "CONFIRMED",
        () => "REJECTED"
      );

    try {
      expect(h.coordinator.getOwnership(A).state)
        .toBe("SETTLING");

      h.reachDeadline();

      expect(h.control.isProcessingOpen())
        .toBe(false);
    } finally {
      pending.resolve(undefined);
      await result;
    }

    expect(await result).toBe("REJECTED");

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getUnresolvedAdmissionCount())
      .toBe(1);

    expect(operation).toHaveBeenCalledTimes(1);

    expect(h.closeAndFence()).toEqual([]);
  });

  it("E20 preserves uncertain completion without automatic retry", async () => {
    const h = setup();

    h.settle();
    h.beginGrace();

    const operation = vi.fn(async () => {
      throw new Error("Synthetic uncertain completion outcome");
    });

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(operation).toHaveBeenCalledTimes(1);

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow();

    expect(operation).toHaveBeenCalledTimes(1);

    h.reachDeadline();

    expect(h.closeAndFence()).toEqual([]);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");
  });

  it("E21 preserves confirmed completion when other admissions are fenced", async () => {
    const h = setup();

    h.register(B);
    h.settle();
    h.beginGrace();

    const operation = vi.fn(async () => {});

    await h.coordinator.completeAdmission(
      A,
      h.settlement,
      operation
    );

    const confirmed =
      h.coordinator.getOwnership(A);

    h.reachDeadline();

    const fenced = h.closeAndFence();

    expect(fenced.map((item) => item.admissionId))
      .toEqual([B]);

    expect(h.coordinator.getOwnership(A))
      .toEqual(confirmed);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("COMPLETED_CONFIRMED");

    expect(h.coordinator.getOwnership(B).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getUnresolvedAdmissionCount())
      .toBe(1);

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("E22 does not fabricate application settlement during deadline fencing", async () => {
    const h = setup();

    h.settlement.registerWork("pending-work");

    const before = h.settlement.snapshot();

    h.beginGrace();
    h.reachDeadline();

    expect(h.closeAndFence()).toHaveLength(1);

    expect(h.settlement.snapshot())
      .toEqual(before);

    expect(h.settlement.isApplicationSettled())
      .toBe(false);

    expect(h.settlement.snapshot().pendingWorkCount)
      .toBe(1);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    const operation = vi.fn(async () => {});

    await expect(
      h.coordinator.completeAdmission(
        A,
        h.settlement,
        operation
      )
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();

    expect(h.settlement.snapshot())
      .toEqual(before);
  });
});
