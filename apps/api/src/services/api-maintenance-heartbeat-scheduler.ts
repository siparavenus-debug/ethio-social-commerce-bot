import {
  ApiMaintenanceCoordinator,
  NOMINAL_HEARTBEAT_INTERVAL_MS,
  type MaintenanceHeartbeatOperation
} from "./api-maintenance-coordinator.js";

interface ScheduledHeartbeat {
  timer: ReturnType<typeof setTimeout> | undefined;
  running: boolean;
  inFlight: boolean;
}

export class ApiMaintenanceHeartbeatScheduler {
  private readonly scheduled = new Map<string, ScheduledHeartbeat>();
  private schedulingClosed = false;

  constructor(
    private readonly coordinator: ApiMaintenanceCoordinator,
    private readonly operation: MaintenanceHeartbeatOperation,
    private readonly intervalMs = NOMINAL_HEARTBEAT_INTERVAL_MS
  ) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
      throw new Error("Invalid maintenance heartbeat interval.");
    }
  }

  start(admissionId: string): void {
    if (this.schedulingClosed) {
      throw new Error(
        "Maintenance heartbeat scheduling is closed."
      );
    }
    if (this.scheduled.has(admissionId)) {
      throw new Error("Maintenance heartbeat already scheduled.");
    }

    const ownership = this.coordinator.getOwnership(admissionId);

    if (
      ownership.state !== "OWNED" &&
      ownership.state !== "PROCESSING"
    ) {
      throw new Error(
        "Maintenance admission is not eligible for heartbeat scheduling."
      );
    }

    const entry: ScheduledHeartbeat = {
      timer: undefined,
      running: true,
      inFlight: false
    };

    this.scheduled.set(admissionId, entry);
    this.scheduleNext(admissionId, entry);
  }

  stop(admissionId: string): void {
    const entry = this.scheduled.get(admissionId);

    if (!entry) {
      return;
    }

    entry.running = false;

    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }

    this.scheduled.delete(admissionId);
  }

  stopAll(): void {
    this.schedulingClosed = true;

    for (const admissionId of this.scheduled.keys()) {
      this.stop(admissionId);
    }
  }

  isScheduled(admissionId: string): boolean {
    return this.scheduled.get(admissionId)?.running === true;
  }

  isHeartbeatInFlight(admissionId: string): boolean {
    return (
      this.scheduled.get(admissionId)?.inFlight === true ||
      this.coordinator.isHeartbeatInFlight(admissionId)
    );
  }

  private scheduleNext(
    admissionId: string,
    entry: ScheduledHeartbeat
  ): void {
    if (!entry.running) {
      return;
    }

    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.runHeartbeat(admissionId, entry);
    }, this.intervalMs);

    entry.timer.unref?.();
  }

  private async runHeartbeat(
    admissionId: string,
    entry: ScheduledHeartbeat
  ): Promise<void> {
    if (!entry.running || entry.inFlight) {
      return;
    }

    entry.inFlight = true;

    try {
      await this.coordinator.heartbeatAdmission(
        admissionId,
        this.operation
      );

      if (!entry.running) {
        return;
      }

      const ownership = this.coordinator.getOwnership(admissionId);

      if (
        ownership.state !== "OWNED" &&
        ownership.state !== "PROCESSING"
      ) {
        this.stop(admissionId);
        return;
      }

      this.scheduleNext(admissionId, entry);
    } catch {
      this.stop(admissionId);
    } finally {
      entry.inFlight = false;
    }
  }
}
