import { describe, expect, it } from "vitest";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

describe("ApiMaintenanceApplicationSettlement — I3-B", () => {
  function createTracker() {
    return new ApiMaintenanceApplicationSettlement(
      "settlement-test-admission"
    );
  }

  it("starts unsettled with no outstanding work", () => {
    const tracker = createTracker();

    expect(tracker.isApplicationSettled()).toBe(false);
    expect(tracker.getPendingWorkCount()).toBe(0);
    expect(tracker.snapshot().outcome).toBeNull();
  });

  it("rejects an empty admission identity", () => {
    expect(
      () => new ApiMaintenanceApplicationSettlement(" ")
    ).toThrow(
      "Application settlement requires an admission identity."
    );
  });

  it("registers and tracks outstanding work", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");
    tracker.registerWork("work-2");

    expect(tracker.getPendingWorkCount()).toBe(2);
    expect(tracker.snapshot().pendingWorkCount).toBe(2);
  });

  it("rejects duplicate or empty work identities", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");

    expect(() => tracker.registerWork("work-1"))
      .toThrow("Application work identity already exists.");

    expect(() => tracker.registerWork(" "))
      .toThrow("Invalid application work identity.");
  });

  it("rejects finalization while work registration is open", () => {
    const tracker = createTracker();

    expect(() =>
      tracker.signalApplicationSettled("SUCCEEDED")
    ).toThrow("Application work registration remains open.");

    expect(tracker.isApplicationSettled()).toBe(false);
  });

  it("rejects settlement while work remains pending", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");
    tracker.closeRegistration();

    expect(() =>
      tracker.signalApplicationSettled("SUCCEEDED")
    ).toThrow("Application work remains outstanding.");

    expect(tracker.isApplicationSettled()).toBe(false);
  });

  it("permits settlement after all work settles", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");
    tracker.registerWork("work-2");

    tracker.settleWork("work-1");
    tracker.settleWork("work-2");
    tracker.closeRegistration();

    const result =
      tracker.signalApplicationSettled("SUCCEEDED");

    expect(result.outcome).toBe("SUCCEEDED");
    expect(result.pendingWorkCount).toBe(0);
    expect(result.settledWorkCount).toBe(2);
    expect(tracker.isApplicationSettled()).toBe(true);
  });

  it("records explicit FAILED application settlement", () => {
    const tracker = createTracker();
    tracker.closeRegistration();

    const result =
      tracker.signalApplicationSettled("FAILED");

    expect(result.outcome).toBe("FAILED");
    expect(tracker.isApplicationSettled()).toBe(true);
  });

  it("rejects repeated or unknown work settlement", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");
    tracker.settleWork("work-1");

    expect(() => tracker.settleWork("work-1"))
      .toThrow(
        "Application work is not eligible for settlement."
      );

    expect(() => tracker.settleWork("unknown"))
      .toThrow(
        "Application work is not eligible for settlement."
      );
  });

  it("rejects unverified transfer and preserves pending work", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");

    expect(() =>
      tracker.transferWork("work-1", "handoff-reference")
    ).toThrow(
      "Application work transfer requires verified receiving-lifecycle acknowledgement."
    );

    expect(tracker.getPendingWorkCount()).toBe(1);
    expect(tracker.snapshot().transferredWorkCount).toBe(0);
    tracker.closeRegistration();

    expect(() =>
      tracker.signalApplicationSettled("SUCCEEDED")
    ).toThrow("Application work remains outstanding.");
  });

  it("rejects empty transfer evidence without changing ownership", () => {
    const tracker = createTracker();

    tracker.registerWork("work-1");

    expect(() =>
      tracker.transferWork("work-1", " ")
    ).toThrow(
      "Application work transfer requires verified receiving-lifecycle acknowledgement."
    );

    expect(tracker.snapshot().pendingWorkCount).toBe(1);
    expect(tracker.snapshot().transferredWorkCount).toBe(0);
  });
  it("rejects duplicate finalization and new work afterward", () => {
    const tracker = createTracker();
    tracker.closeRegistration();

    tracker.signalApplicationSettled("SUCCEEDED");

    expect(() =>
      tracker.signalApplicationSettled("FAILED")
    ).toThrow(
      "Application settlement is already finalized."
    );

    expect(() => tracker.registerWork("late-work"))
      .toThrow(
        "Application settlement is already finalized."
      );
  });

  it("rejects invalid settlement outcomes", () => {
    const tracker = createTracker();

    expect(() =>
      tracker.signalApplicationSettled(
        "UNKNOWN" as "SUCCEEDED"
      )
    ).toThrow("Invalid application settlement outcome.");

    expect(tracker.isApplicationSettled()).toBe(false);
  });
});

