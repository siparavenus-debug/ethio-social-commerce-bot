import {
  afterEach,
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
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

const A = "shutdown-processing-admission-a";
const B = "shutdown-processing-admission-b";
const C = "shutdown-processing-admission-c";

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
  }

  return {
    control,
    coordinator,
    register,
    setTime(value: number) {
      now = value;
    }
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shutdown processing and ownership fencing", () => {
  it("E01 preserves existing ownership during graceful processing", () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    h.control.beginShutdown("SIGTERM");
    h.setTime(19_999);

    expect(h.control.isAdmissionOpen()).toBe(false);
    expect(h.control.isProcessingOpen()).toBe(true);

    expect(() =>
      h.coordinator.assertProtectedExecutionEligible(A)
    ).not.toThrow();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("PROCESSING");

    expect(h.coordinator.getActiveAdmissionCount())
      .toBe(1);
  });

  it("E02 permits an eligible heartbeat during grace", async () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    h.control.beginShutdown("SIGINT");
    h.setTime(10_000);

    const expiry = new Date(Date.now() + 60_000);

    const operation = vi.fn(async () => expiry);

    await expect(
      h.coordinator.heartbeatAdmission(A, operation)
    ).resolves.toEqual(expiry);

    expect(operation).toHaveBeenCalledTimes(1);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("PROCESSING");

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);
  });

  it("E03 denies protected execution at the exact deadline", () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    h.control.beginShutdown("SIGTERM");
    h.setTime(20_000);

    expect(h.control.isProcessingOpen()).toBe(false);

    expect(() =>
      h.coordinator.assertProtectedExecutionEligible(A)
    ).toThrow("Maintenance shutdown processing is closed.");

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");
  });

  it("E04 rejects fencing before shutdown begins", () => {
    const h = setup();

    h.register(A);

    expect(() =>
      h.coordinator.fenceUnfinishedAdmissions()
    ).toThrow();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("OWNED");
  });

  it("E05 rejects fencing while processing remains open", () => {
    const h = setup();

    h.register(A);

    h.control.beginShutdown("SIGTERM");
    h.setTime(19_999);

    expect(() =>
      h.coordinator.fenceUnfinishedAdmissions()
    ).toThrow();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("OWNED");
  });

  it("E06 fences independent unfinished admissions", () => {
    const h = setup();

    h.register(A);
    h.register(B);

    h.coordinator.markProcessing(B);

    h.control.beginShutdown("SIGTERM");
    h.control.closeProcessing();

    const fenced =
      h.coordinator.fenceUnfinishedAdmissions();

    expect(fenced.map((item) => item.admissionId))
      .toEqual([A, B]);

    expect(fenced.every(
      (item) => item.state === "UNRESOLVED"
    )).toBe(true);

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getOwnership(B).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getActiveAdmissionCount())
      .toBe(0);

    expect(h.coordinator.getUnresolvedAdmissionCount())
      .toBe(2);

    expect(JSON.stringify(fenced))
      .not.toContain("a".repeat(64));
  });

  it("E07 preserves previously unresolved ownership", () => {
    const h = setup();

    h.register(A);
    h.register(B);
    h.register(C);

    h.coordinator.markUnresolved(B);

    const previous =
      h.coordinator.getOwnership(B);

    h.control.beginShutdown("SIGTERM");
    h.setTime(20_000);

    const fenced =
      h.coordinator.fenceUnfinishedAdmissions();

    expect(fenced.map((item) => item.admissionId))
      .toEqual([A, C]);

    expect(h.coordinator.getOwnership(B))
      .toEqual(previous);

    expect(h.coordinator.getUnresolvedAdmissionCount())
      .toBe(3);
  });

  it("E08 makes repeated fencing idempotent", () => {
    const h = setup();

    h.register(A);

    h.control.beginShutdown("SIGTERM");
    h.control.closeProcessing();

    expect(h.coordinator.fenceUnfinishedAdmissions())
      .toHaveLength(1);

    expect(h.coordinator.fenceUnfinishedAdmissions())
      .toEqual([]);

    expect(h.coordinator.getUnresolvedAdmissionCount())
      .toBe(1);
  });

  it("E09 denies new heartbeat operations after cutoff", async () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    h.control.beginShutdown("SIGTERM");
    h.setTime(20_000);

    const operation = vi.fn(
      async () => new Date(Date.now() + 60_000)
    );

    await expect(
      h.coordinator.heartbeatAdmission(A, operation)
    ).rejects.toThrow();

    expect(operation).not.toHaveBeenCalled();

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);
  });

  it("E10 preserves outstanding heartbeat accounting after fencing", async () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    const pending = deferred<Date>();

    const operation = vi.fn(() => pending.promise);

    const result = h.coordinator
      .heartbeatAdmission(A, operation)
      .then(
        () => "CONFIRMED",
        () => "REJECTED"
      );

    try {
      expect(operation).toHaveBeenCalledTimes(1);

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(1);

      h.control.beginShutdown("SIGTERM");
      h.control.closeProcessing();

      h.coordinator.fenceUnfinishedAdmissions();

      expect(h.coordinator.getOwnership(A).state)
        .toBe("UNRESOLVED");

      expect(h.coordinator.isHeartbeatInFlight(A))
        .toBe(true);

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(1);
    } finally {
      pending.resolve(
        new Date(Date.now() + 60_000)
      );

      await result;
    }

    expect(await result).toBe("REJECTED");

    expect(h.coordinator.isHeartbeatInFlight(A))
      .toBe(false);

    expect(h.coordinator.getActiveMaintenanceOperationCount())
      .toBe(0);
  });

  it("E11 rejects a late heartbeat result without restoring the lease", async () => {
    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    const previousExpiry =
      h.coordinator.getLeaseExpiry(A);

    const pending = deferred<Date>();

    const operation = vi.fn(() => pending.promise);

    const result = h.coordinator
      .heartbeatAdmission(A, operation)
      .then(
        () => "CONFIRMED",
        () => "REJECTED"
      );

    try {
      h.control.beginShutdown("SIGTERM");
      h.setTime(20_000);
    } finally {
      pending.resolve(
        new Date(Date.now() + 120_000)
      );

      await result;
    }

    expect(await result).toBe("REJECTED");

    expect(h.coordinator.getOwnership(A).state)
      .toBe("UNRESOLVED");

    expect(h.coordinator.getLeaseExpiry(A))
      .toEqual(previousExpiry);

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("E12 permanently stops future heartbeat timers", async () => {
    vi.useFakeTimers();

    const h = setup();

    h.register(A);
    h.register(B);

    const operation = vi.fn(
      async () => new Date(Date.now() + 60_000)
    );

    const scheduler =
      new ApiMaintenanceHeartbeatScheduler(
        h.coordinator,
        operation,
        100
      );

    try {
      scheduler.start(A);
      scheduler.start(B);

      expect(scheduler.isScheduled(A)).toBe(true);
      expect(scheduler.isScheduled(B)).toBe(true);

      h.control.beginShutdown("SIGTERM");
      h.control.closeProcessing();

      scheduler.stopAll();
      scheduler.stopAll();

      expect(scheduler.isScheduled(A)).toBe(false);
      expect(scheduler.isScheduled(B)).toBe(false);

      expect(() => scheduler.start(A))
        .toThrow("Maintenance heartbeat scheduling is closed.");

      await vi.advanceTimersByTimeAsync(1_000);

      expect(operation).not.toHaveBeenCalled();
    } finally {
      scheduler.stopAll();
    }
  });

  it("E13 prevents an outstanding scheduled heartbeat from restarting", async () => {
    vi.useFakeTimers();

    const h = setup();

    h.register(A);
    h.coordinator.markProcessing(A);

    const pending = deferred<Date>();

    const operation = vi.fn(() => pending.promise);

    const scheduler =
      new ApiMaintenanceHeartbeatScheduler(
        h.coordinator,
        operation,
        100
      );

    try {
      scheduler.start(A);

      await vi.advanceTimersByTimeAsync(100);

      expect(operation).toHaveBeenCalledTimes(1);

      expect(scheduler.isHeartbeatInFlight(A))
        .toBe(true);

      h.control.beginShutdown("SIGTERM");
      h.control.closeProcessing();

      scheduler.stopAll();
      h.coordinator.fenceUnfinishedAdmissions();

      expect(scheduler.isScheduled(A))
        .toBe(false);

      expect(scheduler.isHeartbeatInFlight(A))
        .toBe(true);

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(1);

      pending.resolve(
        new Date(Date.now() + 60_000)
      );

      await vi.advanceTimersByTimeAsync(1_000);

      expect(operation).toHaveBeenCalledTimes(1);

      expect(scheduler.isScheduled(A))
        .toBe(false);

      expect(scheduler.isHeartbeatInFlight(A))
        .toBe(false);

      expect(h.coordinator.getActiveMaintenanceOperationCount())
        .toBe(0);

      expect(h.coordinator.getOwnership(A).state)
        .toBe("UNRESOLVED");
    } finally {
      scheduler.stopAll();

      pending.resolve(
        new Date(Date.now() + 60_000)
      );

      await vi.advanceTimersByTimeAsync(0);
    }
  });
});
