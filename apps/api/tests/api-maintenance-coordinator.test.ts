import { describe, expect, it, vi } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";
import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

function createAdmission(
  admissionId = "admission-1"
) {
  return {
    admissionId,
    admittedGeneration: 1,
    admissionCapability: "a".repeat(64)
  };
}

describe("ApiMaintenanceCoordinator — I1", () => {
  it("generates a valid UUIDv4 instance identity", () => {
    const coordinator =
      new ApiMaintenanceCoordinator();

    expect(coordinator.instanceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    );
  });

  it("rejects an invalid instance identity", () => {
    expect(
      () => new ApiMaintenanceCoordinator("invalid")
    ).toThrow(
      "Invalid maintenance coordinator instance identity."
    );
  });

  it("registers and acknowledges admission ownership", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    const ownership = coordinator.registerAdmission(
      createAdmission()
    );

    expect(ownership).toEqual({
      admissionId: "admission-1",
      admittedGeneration: 1,
      state: "OWNED"
    });

    expect(coordinator.getActiveAdmissionCount()).toBe(1);
    expect(ownership).not.toHaveProperty(
      "admissionCapability"
    );
  });

  it("rejects duplicate admission ownership", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    coordinator.registerAdmission(createAdmission());

    expect(
      () => coordinator.registerAdmission(createAdmission())
    ).toThrow(
      "Maintenance admission ownership already exists."
    );
  });

  it("rejects invalid admission credentials", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    expect(
      () => coordinator.registerAdmission({
        admissionId: "",
        admittedGeneration: 1,
        admissionCapability: "invalid"
      })
    ).toThrow(
      "Invalid maintenance admission ownership credentials."
    );
  });

  it("transitions owned admission into processing", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    coordinator.registerAdmission(createAdmission());

    expect(
      coordinator.markProcessing("admission-1").state
    ).toBe("PROCESSING");
  });

  it("rejects repeated processing transition", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    coordinator.registerAdmission(createAdmission());
    coordinator.markProcessing("admission-1");

    expect(
      () => coordinator.markProcessing("admission-1")
    ).toThrow(
      "Maintenance admission cannot enter processing."
    );
  });

  it("preserves unresolved admission state", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    coordinator.registerAdmission(createAdmission());
    coordinator.markProcessing("admission-1");

    expect(
      coordinator.markUnresolved("admission-1").state
    ).toBe("UNRESOLVED");

    expect(coordinator.getActiveAdmissionCount()).toBe(0);

    expect(
      () => coordinator.markProcessing("admission-1")
    ).toThrow();
  });

  it("rejects unknown admission ownership", () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    expect(
      () => coordinator.getOwnership("unknown")
    ).toThrow(
      "Maintenance admission ownership not found."
    );
  });
});

describe("ApiMaintenanceCoordinator — I2-A heartbeat", () => {
  const instanceId =
    "123e4567-e89b-42d3-a456-426614174000";

  function createCoordinator() {
    const coordinator =
      new ApiMaintenanceCoordinator(instanceId);

    coordinator.registerAdmission({
      admissionId: "heartbeat-admission",
      admittedGeneration: 1,
      admissionCapability: "b".repeat(64)
    });

    return coordinator;
  }

  it("accepts a confirmed heartbeat and updates lease expiry", async () => {
    const coordinator = createCoordinator();

    const expiry = new Date(Date.now() + 60_000);

    const operation = vi.fn(async () => expiry);

    const result = await coordinator.heartbeatAdmission(
      "heartbeat-admission",
      operation
    );

    expect(result).toEqual(expiry);

    expect(operation).toHaveBeenCalledWith(
      "heartbeat-admission",
      "b".repeat(64),
      60
    );

    expect(
      coordinator.getLeaseExpiry("heartbeat-admission")
    ).toEqual(expiry);

    expect(
      coordinator.getOwnership("heartbeat-admission").state
    ).toBe("OWNED");
  });

  it("rejects overlapping heartbeat operations", async () => {
    const coordinator = createCoordinator();

    let release!: (expiry: Date) => void;

    const operation = () =>
      new Promise<Date>((resolve) => {
        release = resolve;
      });

    const pending = coordinator.heartbeatAdmission(
      "heartbeat-admission",
      operation
    );

    expect(
      coordinator.isHeartbeatInFlight("heartbeat-admission")
    ).toBe(true);

    await expect(
      coordinator.heartbeatAdmission(
        "heartbeat-admission",
        async () => new Date(Date.now() + 60_000)
      )
    ).rejects.toThrow(
      "Maintenance heartbeat is already in progress."
    );

    release(new Date(Date.now() + 60_000));

    await pending;

    expect(
      coordinator.isHeartbeatInFlight("heartbeat-admission")
    ).toBe(false);
  });

  it("preserves unresolved state after heartbeat failure", async () => {
    const coordinator = createCoordinator();

    await expect(
      coordinator.heartbeatAdmission(
        "heartbeat-admission",
        async () => {
          throw new Error("Database outcome unknown");
        }
      )
    ).rejects.toThrow(
      "Maintenance heartbeat outcome is unresolved."
    );

    expect(
      coordinator.getOwnership("heartbeat-admission").state
    ).toBe("UNRESOLVED");

    expect(
      coordinator.isHeartbeatInFlight("heartbeat-admission")
    ).toBe(false);
  });

  it("rejects an expired heartbeat result", async () => {
    const coordinator = createCoordinator();

    await expect(
      coordinator.heartbeatAdmission(
        "heartbeat-admission",
        async () => new Date(Date.now() - 1000)
      )
    ).rejects.toThrow(
      "Maintenance heartbeat outcome is unresolved."
    );

    expect(
      coordinator.getOwnership("heartbeat-admission").state
    ).toBe("UNRESOLVED");
  });

  it("does not restore ownership after it becomes unresolved", async () => {
    const coordinator = createCoordinator();

    let release!: (expiry: Date) => void;

    const pending = coordinator.heartbeatAdmission(
      "heartbeat-admission",
      () =>
        new Promise<Date>((resolve) => {
          release = resolve;
        })
    );

    coordinator.markUnresolved("heartbeat-admission");

    release(new Date(Date.now() + 60_000));

    await expect(pending).rejects.toThrow(
      "Maintenance heartbeat outcome is unresolved."
    );

    expect(
      coordinator.getOwnership("heartbeat-admission").state
    ).toBe("UNRESOLVED");
  });

  it("rejects heartbeat after ownership is unresolved", async () => {
    const coordinator = createCoordinator();

    coordinator.markUnresolved("heartbeat-admission");

    await expect(
      coordinator.heartbeatAdmission(
        "heartbeat-admission",
        async () => new Date(Date.now() + 60_000)
      )
    ).rejects.toThrow(
      "Maintenance admission is not eligible for heartbeat."
    );
  });
});


describe("ApiMaintenanceCoordinator — I2-B3 execution fencing", () => {
  function createFixture() {
    const coordinator = new ApiMaintenanceCoordinator();

    coordinator.registerAdmission({
      admissionId: "fencing-admission",
      admittedGeneration: 1,
      admissionCapability: "e".repeat(64)
    });

    return coordinator;
  }

  it("permits locally eligible protected execution", () => {
    const coordinator = createFixture();

    expect(() =>
      coordinator.assertProtectedExecutionEligible(
        "fencing-admission"
      )
    ).not.toThrow();
  });

  it("rejects protected execution after local lease expiry", () => {
    vi.useFakeTimers();

    try {
      const coordinator = createFixture();

      vi.advanceTimersByTime(60_001);

      expect(() =>
        coordinator.assertProtectedExecutionEligible(
          "fencing-admission"
        )
      ).toThrow("Maintenance admission lease expired.");

      expect(
        coordinator.getOwnership("fencing-admission").state
      ).toBe("UNRESOLVED");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects protected execution after unresolved heartbeat", async () => {
    const coordinator = createFixture();

    await expect(
      coordinator.heartbeatAdmission(
        "fencing-admission",
        async () => {
          throw new Error("Uncertain heartbeat outcome");
        }
      )
    ).rejects.toThrow();

    expect(() =>
      coordinator.assertProtectedExecutionEligible(
        "fencing-admission"
      )
    ).toThrow(
      "Maintenance admission is not eligible for protected execution."
    );
  });

  it("rejects protected execution for unknown admission", () => {
    const coordinator = createFixture();

    expect(() =>
      coordinator.assertProtectedExecutionEligible(
        "unknown-admission"
      )
    ).toThrow("Maintenance admission ownership not found.");
  });

  it("does not restore eligibility after lease expiry", async () => {
    vi.useFakeTimers();

    try {
      const coordinator = createFixture();

      let release!: (expiry: Date) => void;

      const pending = coordinator.heartbeatAdmission(
        "fencing-admission",
        () =>
          new Promise<Date>((resolve) => {
            release = resolve;
          })
      );

      vi.advanceTimersByTime(60_001);

      expect(() =>
        coordinator.assertProtectedExecutionEligible(
          "fencing-admission"
        )
      ).toThrow("Maintenance admission lease expired.");

      release(new Date(Date.now() + 60_000));

      await expect(pending).rejects.toThrow();

      expect(
        coordinator.getOwnership("fencing-admission").state
      ).toBe("UNRESOLVED");
    } finally {
      vi.useRealTimers();
    }
  });
});
describe("ApiMaintenanceCoordinator — I5-D7 completion integrity", () => {
  function setup() {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    coordinator.registerAdmission(
      createAdmission("completion-admission")
    );

    coordinator.markProcessing("completion-admission");

    const settlement =
      new ApiMaintenanceApplicationSettlement(
        "completion-admission"
      );

    const operation = vi.fn(async () => {});

    return { coordinator, settlement, operation };
  }

  it("rejects completion before application settlement", async () => {
    const context = setup();

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(context.operation).not.toHaveBeenCalled();
  });

  it("rejects completion while registration remains open", async () => {
    const context = setup();

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(context.settlement.snapshot().registrationClosed)
      .toBe(false);

    expect(context.operation).not.toHaveBeenCalled();
  });

  it("rejects completion while registered work remains pending", async () => {
    const context = setup();

    context.settlement.registerWork("pending-work");
    context.settlement.closeRegistration();

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(context.operation).not.toHaveBeenCalled();
  });

  it("rejects successful settlement with unresolved failures", async () => {
    const context = setup();

    context.settlement.registerWork("failed-work");
    context.settlement.recordWorkFailure("failed-work");
    context.settlement.settleWork("failed-work");
    context.settlement.closeRegistration();

    expect(() => {
      context.settlement.signalApplicationSettled(
        "SUCCEEDED"
      );
    }).toThrow(
      "Unresolved application work failures prevent success."
    );

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(context.operation).not.toHaveBeenCalled();
  });

  it("accepts explicit failed settlement with unresolved failures", async () => {
    const context = setup();

    context.settlement.registerWork("failed-work");
    context.settlement.recordWorkFailure("failed-work");
    context.settlement.settleWork("failed-work");
    context.settlement.closeRegistration();
    context.settlement.signalApplicationSettled("FAILED");

    const result =
      await context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      );

    expect(result.state).toBe("COMPLETED_CONFIRMED");
    expect(context.operation).toHaveBeenCalledTimes(1);
  });

  it("accepts successful settlement after explicit recovery", async () => {
    const context = setup();

    context.settlement.registerWork("recovered-work");
    context.settlement.recordWorkFailure("recovered-work");
    context.settlement.settleWork("recovered-work");
    context.settlement.resolveWorkFailure("recovered-work");
    context.settlement.closeRegistration();
    context.settlement.signalApplicationSettled("SUCCEEDED");

    const result =
      await context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      );

    expect(result.state).toBe("COMPLETED_CONFIRMED");
    expect(context.operation).toHaveBeenCalledTimes(1);
  });

  it("rejects repeated durable completion", async () => {
    const context = setup();

    context.settlement.closeRegistration();
    context.settlement.signalApplicationSettled("SUCCEEDED");

    await context.coordinator.completeAdmission(
      "completion-admission",
      context.settlement,
      context.operation
    );

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Maintenance admission is not eligible for completion."
    );

    expect(context.operation).toHaveBeenCalledTimes(1);
  });

  it("preserves unresolved ownership after uncertain durable completion", async () => {
    const context = setup();

    context.settlement.closeRegistration();
    context.settlement.signalApplicationSettled("SUCCEEDED");

    context.operation.mockRejectedValueOnce(
      new Error("Database outcome unknown")
    );

    await expect(
      context.coordinator.completeAdmission(
        "completion-admission",
        context.settlement,
        context.operation
      )
    ).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(
      context.coordinator.getOwnership(
        "completion-admission"
      ).state
    ).toBe("UNRESOLVED");

    expect(context.operation).toHaveBeenCalledTimes(1);
  });
});
