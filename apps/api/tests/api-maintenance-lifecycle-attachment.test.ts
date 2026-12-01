import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import type {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

function setup() {
  const coordinator = {
    assertProtectedExecutionEligible: vi.fn(),
    markUnresolved: vi.fn()
  };

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  };

  const manager = new ApiMaintenanceLifecycleAttachmentManager(
    coordinator as unknown as ApiMaintenanceCoordinator,
    scheduler as unknown as ApiMaintenanceHeartbeatScheduler
  );

  return {
    coordinator,
    scheduler,
    manager
  };
}

describe("maintenance lifecycle attachment", () => {
  it("starts heartbeat before publishing the attachment", () => {
    const context = setup();

    context.scheduler.start.mockImplementation(() => {
      expect(context.manager.has("admission-1")).toBe(false);
    });

    const attachment = context.manager.attach("admission-1");

    expect(context.scheduler.start).toHaveBeenCalledWith(
      "admission-1"
    );

    expect(attachment.settlement.admissionId).toBe(
      "admission-1"
    );

    expect(context.manager.get("admission-1")).toBe(attachment);
  });

  it("rejects duplicate attachment without restarting heartbeat", () => {
    const context = setup();

    context.manager.attach("admission-1");

    expect(() => {
      context.manager.attach("admission-1");
    }).toThrow("already attached");

    expect(context.scheduler.start).toHaveBeenCalledTimes(1);
  });

  it("blocks attachment when ownership is ineligible", () => {
    const context = setup();

    context.coordinator.assertProtectedExecutionEligible
      .mockImplementationOnce(() => {
        throw new Error("Ownership ineligible");
      });

    expect(() => {
      context.manager.attach("admission-1");
    }).toThrow("Ownership ineligible");

    expect(context.scheduler.start).not.toHaveBeenCalled();
    expect(context.manager.has("admission-1")).toBe(false);
  });

  it("marks ownership unresolved when heartbeat startup fails", () => {
    const context = setup();

    context.scheduler.start.mockImplementationOnce(() => {
      throw new Error("Heartbeat startup failed");
    });

    expect(() => {
      context.manager.attach("admission-1");
    }).toThrow("Heartbeat startup failed");

    expect(context.coordinator.markUnresolved)
      .toHaveBeenCalledWith("admission-1");

    expect(context.manager.has("admission-1")).toBe(false);
  });

  it("stops heartbeat if post-start eligibility fails", () => {
    const context = setup();

    context.coordinator.assertProtectedExecutionEligible
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("Lease no longer eligible");
      });

    expect(() => {
      context.manager.attach("admission-1");
    }).toThrow("Lease no longer eligible");

    expect(context.scheduler.stop)
      .toHaveBeenCalledWith("admission-1");

    expect(context.coordinator.markUnresolved)
      .toHaveBeenCalledWith("admission-1");

    expect(context.manager.has("admission-1")).toBe(false);
  });

  it("creates independent settlement trackers per admission", () => {
    const context = setup();

    const first = context.manager.attach("admission-1");
    const second = context.manager.attach("admission-2");

    first.settlement.registerWork("work-1");

    expect(first.settlement.getPendingWorkCount()).toBe(1);
    expect(second.settlement.getPendingWorkCount()).toBe(0);
  });
});
