import {
  describe,
  expect,
  it
} from "vitest";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

function createSettlement() {
  return new ApiMaintenanceApplicationSettlement(
    "admission-registration-test"
  );
}

describe("application work registration closure", () => {
  it("starts with registration open", () => {
    const settlement = createSettlement();

    expect(settlement.snapshot().registrationClosed)
      .toBe(false);
  });

  it("rejects settlement while registration remains open", () => {
    const settlement = createSettlement();

    expect(() => {
      settlement.signalApplicationSettled("SUCCEEDED");
    }).toThrow(
      "Application work registration remains open."
    );

    expect(settlement.snapshot().outcome).toBeNull();
  });

  it("closes registration explicitly", () => {
    const settlement = createSettlement();

    const snapshot = settlement.closeRegistration();

    expect(snapshot.registrationClosed).toBe(true);
    expect(snapshot.outcome).toBeNull();
  });

  it("rejects new work after registration closes", () => {
    const settlement = createSettlement();

    settlement.closeRegistration();

    expect(() => {
      settlement.registerWork("late-work");
    }).toThrow(
      "Application work registration is closed."
    );
  });

  it("allows previously registered work to settle after closure", () => {
    const settlement = createSettlement();

    settlement.registerWork("existing-work");
    settlement.closeRegistration();

    settlement.settleWork("existing-work");

    expect(settlement.snapshot().pendingWorkCount)
      .toBe(0);

    expect(settlement.snapshot().settledWorkCount)
      .toBe(1);
  });

  it("does not automatically settle outstanding work", () => {
    const settlement = createSettlement();

    settlement.registerWork("pending-work");
    settlement.closeRegistration();

    expect(settlement.snapshot().pendingWorkCount)
      .toBe(1);

    expect(settlement.snapshot().outcome).toBeNull();

    expect(() => {
      settlement.signalApplicationSettled("SUCCEEDED");
    }).toThrow(
      "Application work remains outstanding."
    );
  });

  it("permits settlement after closure and work resolution", () => {
    const settlement = createSettlement();

    settlement.registerWork("completed-work");
    settlement.closeRegistration();
    settlement.settleWork("completed-work");

    const snapshot =
      settlement.signalApplicationSettled("SUCCEEDED");

    expect(snapshot.registrationClosed).toBe(true);
    expect(snapshot.outcome).toBe("SUCCEEDED");
    expect(snapshot.pendingWorkCount).toBe(0);
  });

  it("permits explicit FAILED settlement after closure", () => {
    const settlement = createSettlement();

    settlement.closeRegistration();

    expect(
      settlement.signalApplicationSettled("FAILED").outcome
    ).toBe("FAILED");
  });

  it("rejects duplicate registration closure", () => {
    const settlement = createSettlement();

    settlement.closeRegistration();

    expect(() => {
      settlement.closeRegistration();
    }).toThrow(
      "Application work registration is already closed."
    );
  });

  it("rejects registration closure after final settlement", () => {
    const settlement = createSettlement();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    expect(() => {
      settlement.closeRegistration();
    }).toThrow(
      "Application settlement is already finalized."
    );
  });

  it("rejects duplicate application settlement", () => {
    const settlement = createSettlement();

    settlement.closeRegistration();
    settlement.signalApplicationSettled("SUCCEEDED");

    expect(() => {
      settlement.signalApplicationSettled("FAILED");
    }).toThrow(
      "Application settlement is already finalized."
    );
  });

  it("continues rejecting unverified work transfers", () => {
    const settlement = createSettlement();

    settlement.registerWork("work-1");
    settlement.closeRegistration();

    expect(() => {
      settlement.transferWork("work-1", "receiver-1");
    }).toThrow(
      "Application work transfer requires verified receiving-lifecycle acknowledgement."
    );

    expect(settlement.snapshot().pendingWorkCount)
      .toBe(1);
  });
});
