import {
  ApiMaintenanceApplicationSettlement
} from "./api-maintenance-application-settlement.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "./api-maintenance-heartbeat-scheduler.js";

export interface MaintenanceLifecycleAttachment {
  admissionId: string;
  settlement: ApiMaintenanceApplicationSettlement;
}

export class ApiMaintenanceLifecycleAttachmentManager {
  private readonly attachments =
    new Map<string, MaintenanceLifecycleAttachment>();

  constructor(
    private readonly coordinator: ApiMaintenanceCoordinator,
    private readonly scheduler: ApiMaintenanceHeartbeatScheduler
  ) {}

  attach(admissionId: string): MaintenanceLifecycleAttachment {
    if (this.attachments.has(admissionId)) {
      throw new Error(
        "Maintenance lifecycle is already attached."
      );
    }

    this.coordinator.assertProtectedExecutionEligible(
      admissionId
    );

    const settlement =
      new ApiMaintenanceApplicationSettlement(admissionId);

    try {
      this.scheduler.start(admissionId);

      this.coordinator.assertProtectedExecutionEligible(
        admissionId
      );

      const attachment: MaintenanceLifecycleAttachment = {
        admissionId,
        settlement
      };

      this.attachments.set(admissionId, attachment);

      return attachment;
    } catch (error) {
      this.scheduler.stop(admissionId);

      try {
        this.coordinator.markUnresolved(admissionId);
      } catch {
        // Preserve the original attachment failure.
      }

      throw error;
    }
  }

  get(
    admissionId: string
  ): MaintenanceLifecycleAttachment | undefined {
    return this.attachments.get(admissionId);
  }

  getPendingApplicationWorkCount(): number {
    let count = 0;

    for (const attachment of this.attachments.values()) {
      count += attachment.settlement.getPendingWorkCount();
    }

    return count;
  }

  has(admissionId: string): boolean {
    return this.attachments.has(admissionId);
  }
}
