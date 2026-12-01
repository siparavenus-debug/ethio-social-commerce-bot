import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

describe("ApiMaintenanceHeartbeatScheduler — I2-B", () => {
  const schedulers: ApiMaintenanceHeartbeatScheduler[] = [];

  function createFixture(
    operation: (
      admissionId: string,
      capability: string,
      leaseSeconds: number
    ) => Promise<Date> = async () =>
      new Date(Date.now() + 60_000)
  ) {
    const coordinator = new ApiMaintenanceCoordinator();

    coordinator.registerAdmission({
      admissionId: "scheduler-test-admission",
      admittedGeneration: 1,
      admissionCapability: "c".repeat(64)
    });

    const scheduler = new ApiMaintenanceHeartbeatScheduler(
      coordinator,
      operation,
      20_000
    );

    schedulers.push(scheduler);

    return { coordinator, scheduler };
  }

  afterEach(() => {
    for (const scheduler of schedulers) {
      scheduler.stop("scheduler-test-admission");
    }

    schedulers.length = 0;
    vi.useRealTimers();
  });

  it("does not start automatically", () => {
    const { scheduler } = createFixture();

    expect(
      scheduler.isScheduled("scheduler-test-admission")
    ).toBe(false);
  });

  it("rejects duplicate scheduler activation", () => {
    const { scheduler } = createFixture();

    scheduler.start("scheduler-test-admission");

    expect(() =>
      scheduler.start("scheduler-test-admission")
    ).toThrow("Maintenance heartbeat already scheduled.");
  });

  it("stops without executing a scheduled heartbeat", async () => {
    vi.useFakeTimers();

    const operation = vi.fn(async () =>
      new Date(Date.now() + 60_000)
    );

    const { scheduler } = createFixture(operation);

    scheduler.start("scheduler-test-admission");
    scheduler.stop("scheduler-test-admission");

    await vi.advanceTimersByTimeAsync(40_000);

    expect(operation).not.toHaveBeenCalled();
    expect(
      scheduler.isScheduled("scheduler-test-admission")
    ).toBe(false);
  });

  it("runs a heartbeat at the configured interval", async () => {
    vi.useFakeTimers();

    const operation = vi.fn(async () =>
      new Date(Date.now() + 60_000)
    );

    const { scheduler } = createFixture(operation);

    scheduler.start("scheduler-test-admission");

    await vi.advanceTimersByTimeAsync(19_999);

    expect(operation).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(
      scheduler.isScheduled("scheduler-test-admission")
    ).toBe(true);
  });

  it("does not overlap heartbeat operations", async () => {
    vi.useFakeTimers();

    let release!: (expiry: Date) => void;

    const operation = vi.fn(
      () =>
        new Promise<Date>((resolve) => {
          release = resolve;
        })
    );

    const { scheduler } = createFixture(operation);

    scheduler.start("scheduler-test-admission");

    await vi.advanceTimersByTimeAsync(20_000);

    expect(operation).toHaveBeenCalledTimes(1);
    expect(
      scheduler.isHeartbeatInFlight("scheduler-test-admission")
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(operation).toHaveBeenCalledTimes(1);

    release(new Date(Date.now() + 60_000));

    await Promise.resolve();
    await Promise.resolve();
  });

  it("stops after heartbeat failure and preserves unresolved state", async () => {
    vi.useFakeTimers();

    const operation = vi.fn(async (): Promise<Date> => {
      throw new Error("Database heartbeat failure");
    });

    const { coordinator, scheduler } =
      createFixture(operation);

    scheduler.start("scheduler-test-admission");

    await vi.advanceTimersByTimeAsync(20_000);

    expect(
      coordinator.getOwnership("scheduler-test-admission").state
    ).toBe("UNRESOLVED");

    expect(
      scheduler.isScheduled("scheduler-test-admission")
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(40_000);

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("does not restart unresolved ownership", () => {
    const { coordinator, scheduler } = createFixture();

    coordinator.markUnresolved("scheduler-test-admission");

    expect(() =>
      scheduler.start("scheduler-test-admission")
    ).toThrow(
      "Maintenance admission is not eligible for heartbeat scheduling."
    );
  });

  it("stopping an in-flight heartbeat does not cancel its operation", async () => {
    vi.useFakeTimers();

    let release!: (expiry: Date) => void;

    const operation = vi.fn(
      () =>
        new Promise<Date>((resolve) => {
          release = resolve;
        })
    );

    const { coordinator, scheduler } =
      createFixture(operation);

    scheduler.start("scheduler-test-admission");

    await vi.advanceTimersByTimeAsync(20_000);

    scheduler.stop("scheduler-test-admission");

    expect(
      scheduler.isScheduled("scheduler-test-admission")
    ).toBe(false);

    expect(
      coordinator.isHeartbeatInFlight("scheduler-test-admission")
    ).toBe(true);

    release(new Date(Date.now() + 60_000));

    await vi.advanceTimersByTimeAsync(0);

    expect(
      coordinator.isHeartbeatInFlight("scheduler-test-admission")
    ).toBe(false);

    await vi.advanceTimersByTimeAsync(40_000);

    expect(operation).toHaveBeenCalledTimes(1);
  });
});
