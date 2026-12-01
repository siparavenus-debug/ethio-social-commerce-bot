import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

import {
  API_SHUTDOWN_TOTAL_MS,
  API_SHUTDOWN_PROCESSING_MS,
  API_SHUTDOWN_CLEANUP_RESERVE_MS,
  ApiMaintenanceShutdownControl
} from "../src/services/api-maintenance-shutdown-control.js";

import {
  registerApiMaintenanceShutdownSignals
} from "../src/services/api-maintenance-shutdown-signals.js";

describe("API maintenance shutdown control", () => {
  it("retains the approved shutdown timing constants", () => {
    expect(API_SHUTDOWN_TOTAL_MS).toBe(30_000);
    expect(API_SHUTDOWN_PROCESSING_MS).toBe(20_000);
    expect(API_SHUTDOWN_CLEANUP_RESERVE_MS).toBe(10_000);

    expect(
      API_SHUTDOWN_PROCESSING_MS +
        API_SHUTDOWN_CLEANUP_RESERVE_MS
    ).toBe(API_SHUTDOWN_TOTAL_MS);
  });

  it("starts with local admission and processing open", () => {
    const control = new ApiMaintenanceShutdownControl();

    expect(control.isShuttingDown()).toBe(false);
    expect(control.isAdmissionOpen()).toBe(true);
    expect(control.isProcessingOpen()).toBe(true);
    expect(control.getTiming()).toBeUndefined();
    expect(control.getPendingAdmissionCount()).toBe(0);
  });

  it("closes new admission synchronously on shutdown", () => {
    const control = new ApiMaintenanceShutdownControl(
      () => 1_000
    );

    expect(control.beginShutdown("SIGTERM")).toBe(true);
    expect(control.isShuttingDown()).toBe(true);
    expect(control.isAdmissionOpen()).toBe(false);
    expect(control.tryBeginAdmission()).toBeUndefined();
    expect(control.getPendingAdmissionCount()).toBe(0);
    expect(control.isProcessingOpen()).toBe(true);

    expect(control.getTiming()).toEqual({
      signal: "SIGTERM",
      startedAtMs: 1_000,
      processingDeadlineMs: 21_000,
      overallDeadlineMs: 31_000
    });
  });

  it("does not extend deadlines on repeated shutdown initiation", () => {
    let now = 1_000;

    const control = new ApiMaintenanceShutdownControl(
      () => now
    );

    expect(control.beginShutdown("SIGINT")).toBe(true);

    const originalTiming = control.getTiming();

    now = 5_000;

    expect(control.beginShutdown("SIGTERM")).toBe(false);
    expect(control.beginShutdown("SIGINT")).toBe(false);
    expect(control.getTiming()).toBe(originalTiming);
    expect(control.getRemainingProcessingMs()).toBe(16_000);
    expect(control.getRemainingOverallMs()).toBe(26_000);
  });

  it("retains pending admission accounting across shutdown", () => {
    const control = new ApiMaintenanceShutdownControl();

    const first = control.tryBeginAdmission();
    const second = control.tryBeginAdmission();

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(control.getPendingAdmissionCount()).toBe(2);

    control.beginShutdown("SIGTERM");

    expect(control.tryBeginAdmission()).toBeUndefined();
    expect(control.getPendingAdmissionCount()).toBe(2);

    first!.release();

    expect(control.getPendingAdmissionCount()).toBe(1);

    second!.release();

    expect(control.getPendingAdmissionCount()).toBe(0);
  });

  it("prevents duplicate accounting release and counter underflow", () => {
    const control = new ApiMaintenanceShutdownControl();

    const pending = control.tryBeginAdmission();

    expect(pending).toBeDefined();

    pending!.release();
    pending!.release();

    expect(control.getPendingAdmissionCount()).toBe(0);
  });

  it("enforces the processing deadline without extending the overall deadline", () => {
    let now = 1_000;

    const control = new ApiMaintenanceShutdownControl(
      () => now
    );

    control.beginShutdown("SIGTERM");

    now = 20_999;

    expect(control.isProcessingOpen()).toBe(true);
    expect(control.getRemainingProcessingMs()).toBe(1);

    now = 21_000;

    expect(control.isProcessingOpen()).toBe(false);
    expect(control.getRemainingProcessingMs()).toBe(0);
    expect(control.getRemainingOverallMs()).toBe(10_000);

    now = 31_001;

    expect(control.getRemainingOverallMs()).toBe(0);
  });

  it("permanently closes processing before the deadline when requested", () => {
    const control = new ApiMaintenanceShutdownControl(
      () => 1_000
    );

    control.beginShutdown("SIGINT");
    control.closeProcessing();
    control.closeProcessing();

    expect(control.isProcessingOpen()).toBe(false);
    expect(control.isAdmissionOpen()).toBe(false);
    expect(control.getRemainingProcessingMs()).toBe(0);
    expect(control.getRemainingOverallMs()).toBe(30_000);
    expect(control.beginShutdown("SIGTERM")).toBe(false);
  });

  it("rejects processing closure before shutdown begins", () => {
    const control = new ApiMaintenanceShutdownControl();

    expect(() => control.closeProcessing()).toThrow();

    expect(control.isAdmissionOpen()).toBe(true);
    expect(control.isProcessingOpen()).toBe(true);
  });
});

describe("API maintenance shutdown signals", () => {
  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes admission before invoking orchestration for %s",
    (signal) => {
      const control = new ApiMaintenanceShutdownControl(
        () => 1_000
      );

      const signalSource = new EventEmitter();
      const onFailure = vi.fn();

      const onShutdown = vi.fn((timing) => {
        expect(control.isAdmissionOpen()).toBe(false);
        expect(control.tryBeginAdmission()).toBeUndefined();
        expect(timing.signal).toBe(signal);
        expect(timing.overallDeadlineMs).toBe(31_000);
      });

      const dispose = registerApiMaintenanceShutdownSignals({
        control,
        signalSource,
        onShutdown,
        onFailure
      });

      try {
        signalSource.emit(signal);

        expect(onShutdown).toHaveBeenCalledTimes(1);
        expect(onFailure).not.toHaveBeenCalled();
      } finally {
        dispose();
      }
    }
  );

  it("ignores repeated and mixed signals while orchestration is pending", async () => {
    let now = 1_000;

    const control = new ApiMaintenanceShutdownControl(
      () => now
    );

    const signalSource = new EventEmitter();

    let resolveShutdown!: () => void;

    const pending = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });

    const onShutdown = vi.fn(() => pending);
    const onFailure = vi.fn();

    const dispose = registerApiMaintenanceShutdownSignals({
      control,
      signalSource,
      onShutdown,
      onFailure
    });

    try {
      signalSource.emit("SIGTERM");

      const originalTiming = control.getTiming();

      now = 5_000;

      signalSource.emit("SIGTERM");
      signalSource.emit("SIGINT");
      signalSource.emit("SIGINT");

      expect(onShutdown).toHaveBeenCalledTimes(1);
      expect(control.getTiming()).toBe(originalTiming);
      expect(control.getRemainingOverallMs()).toBe(26_000);
      expect(control.isAdmissionOpen()).toBe(false);
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      resolveShutdown();
      await pending;
      dispose();
    }
  });

  it("reports synchronous orchestration failure without reopening admission", () => {
    const control = new ApiMaintenanceShutdownControl();
    const signalSource = new EventEmitter();
    const onFailure = vi.fn();

    const onShutdown = vi.fn(() => {
      throw new Error("Synthetic shutdown failure");
    });

    const dispose = registerApiMaintenanceShutdownSignals({
      control,
      signalSource,
      onShutdown,
      onFailure
    });

    try {
      signalSource.emit("SIGTERM");
      signalSource.emit("SIGINT");

      expect(onShutdown).toHaveBeenCalledTimes(1);
      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(control.isAdmissionOpen()).toBe(false);
    } finally {
      dispose();
    }
  });

  it("observes asynchronous orchestration rejection", async () => {
    const control = new ApiMaintenanceShutdownControl();
    const signalSource = new EventEmitter();
    const onFailure = vi.fn();

    const onShutdown = vi.fn(async () => {
      throw new Error("Synthetic asynchronous failure");
    });

    const dispose = registerApiMaintenanceShutdownSignals({
      control,
      signalSource,
      onShutdown,
      onFailure
    });

    try {
      signalSource.emit("SIGINT");

      await Promise.resolve();
      await Promise.resolve();

      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(control.isAdmissionOpen()).toBe(false);

      signalSource.emit("SIGTERM");

      expect(onShutdown).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("removes both listeners and permits repeated disposal", () => {
    const control = new ApiMaintenanceShutdownControl();
    const signalSource = new EventEmitter();
    const onShutdown = vi.fn();

    const dispose = registerApiMaintenanceShutdownSignals({
      control,
      signalSource,
      onShutdown,
      onFailure: vi.fn()
    });

    expect(signalSource.listenerCount("SIGTERM")).toBe(1);
    expect(signalSource.listenerCount("SIGINT")).toBe(1);

    dispose();
    dispose();

    expect(signalSource.listenerCount("SIGTERM")).toBe(0);
    expect(signalSource.listenerCount("SIGINT")).toBe(0);

    signalSource.emit("SIGTERM");
    signalSource.emit("SIGINT");

    expect(onShutdown).not.toHaveBeenCalled();
    expect(control.isShuttingDown()).toBe(false);
  });

  it("rolls back SIGTERM registration if SIGINT registration fails", () => {
    const control = new ApiMaintenanceShutdownControl();
    const emitter = new EventEmitter();

    const signalSource = {
      on(
        signal: "SIGTERM" | "SIGINT",
        listener: () => void
      ) {
        if (signal === "SIGINT") {
          throw new Error("Synthetic registration failure");
        }

        return emitter.on(signal, listener);
      },

      removeListener(
        signal: "SIGTERM" | "SIGINT",
        listener: () => void
      ) {
        return emitter.removeListener(signal, listener);
      }
    };

    expect(() =>
      registerApiMaintenanceShutdownSignals({
        control,
        signalSource,
        onShutdown: vi.fn(),
        onFailure: vi.fn()
      })
    ).toThrow("Synthetic registration failure");

    expect(emitter.listenerCount("SIGTERM")).toBe(0);
    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(control.isShuttingDown()).toBe(false);
  });
});
