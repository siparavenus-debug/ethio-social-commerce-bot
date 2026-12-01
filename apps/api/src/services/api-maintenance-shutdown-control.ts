import { performance } from "node:perf_hooks";

export const API_SHUTDOWN_TOTAL_MS = 30_000;
export const API_SHUTDOWN_PROCESSING_MS = 20_000;
export const API_SHUTDOWN_CLEANUP_RESERVE_MS = 10_000;

export type ApiMaintenanceShutdownSignal =
  | "SIGTERM"
  | "SIGINT";

export type ApiMaintenanceShutdownTiming = Readonly<{
  signal: ApiMaintenanceShutdownSignal;
  startedAtMs: number;
  processingDeadlineMs: number;
  overallDeadlineMs: number;
}>;

export type ApiMaintenancePendingAdmission = Readonly<{
  release: () => void;
}>;

/**
 * Process-local shutdown control.
 *
 * This control never grants durable maintenance authorization.
 * It only adds a local restriction to the existing admission
 * and execution lifecycle.
 */
export class ApiMaintenanceShutdownControl {
  private timing:
    | ApiMaintenanceShutdownTiming
    | undefined;

  private pendingAdmissionCount = 0;

  private processingClosed = false;

  constructor(
    private readonly now: () => number =
      () => performance.now()
  ) {}

  /**
   * Establish the first shutdown cutoff synchronously.
   *
   * Repeated signals cannot replace the original timing
   * or extend either deadline.
   */
  beginShutdown(
    signal: ApiMaintenanceShutdownSignal
  ): boolean {
    if (this.timing !== undefined) {
      return false;
    }

    const startedAtMs = this.now();

    this.timing = Object.freeze({
      signal,
      startedAtMs,
      processingDeadlineMs:
        startedAtMs + API_SHUTDOWN_PROCESSING_MS,
      overallDeadlineMs:
        startedAtMs + API_SHUTDOWN_TOTAL_MS
    });

    return true;
  }

  isShuttingDown(): boolean {
    return this.timing !== undefined;
  }

  isAdmissionOpen(): boolean {
    return (
      this.timing === undefined &&
      !this.processingClosed
    );
  }

  getTiming():
    | ApiMaintenanceShutdownTiming
    | undefined {
    return this.timing;
  }

  /**
   * Acquire accounting before invoking durable admission.
   *
   * The caller must retain this accounting until the
   * admission outcome and ownership handoff are handled.
   */
  tryBeginAdmission():
    | ApiMaintenancePendingAdmission
    | undefined {
    if (!this.isAdmissionOpen()) {
      return undefined;
    }

    this.pendingAdmissionCount += 1;

    let released = false;

    return Object.freeze({
      release: () => {
        if (released) {
          return;
        }

        released = true;
        this.pendingAdmissionCount -= 1;
      }
    });
  }

  getPendingAdmissionCount(): number {
    return this.pendingAdmissionCount;
  }

  /**
   * Close the final processing boundary permanently.
   *
   * This is not evidence of application settlement,
   * durable completion or operation cancellation.
   */
  closeProcessing(): void {
    if (this.timing === undefined) {
      throw new Error(
        "Shutdown must begin before processing closes."
      );
    }

    this.processingClosed = true;
  }

  isProcessingOpen(): boolean {
    if (this.processingClosed) {
      return false;
    }

    if (this.timing === undefined) {
      return true;
    }

    return (
      this.now() <
      this.timing.processingDeadlineMs
    );
  }

  getRemainingProcessingMs(): number {
    if (
      this.timing === undefined ||
      this.processingClosed
    ) {
      return 0;
    }

    return Math.max(
      0,
      this.timing.processingDeadlineMs -
        this.now()
    );
  }

  getRemainingOverallMs(): number {
    if (this.timing === undefined) {
      return 0;
    }

    return Math.max(
      0,
      this.timing.overallDeadlineMs -
        this.now()
    );
  }
}
