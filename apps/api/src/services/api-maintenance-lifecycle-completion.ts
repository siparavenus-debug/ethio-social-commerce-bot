import type {
  ApiMaintenanceCoordinator,
  AdmissionOwnership
} from "./api-maintenance-coordinator.js";

import type {
  MaintenanceCompletionOperation
} from "./api-maintenance-completion-adapter.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "./api-maintenance-heartbeat-scheduler.js";

import type {
  ApiMaintenanceLifecycleAttachmentManager
} from "./api-maintenance-lifecycle-attachment.js";

export class ApiMaintenanceLifecycleCompletion {
  constructor(
    private readonly coordinator: ApiMaintenanceCoordinator,
    private readonly attachments: ApiMaintenanceLifecycleAttachmentManager,
    private readonly scheduler: ApiMaintenanceHeartbeatScheduler,
    private readonly completionOperation: MaintenanceCompletionOperation
  ) {}

  async complete(
    admissionId: string
  ): Promise<AdmissionOwnership> {
    const attachment = this.attachments.get(admissionId);

    if (!attachment || attachment.admissionId !== admissionId) {
      throw new Error(
        "Maintenance lifecycle attachment not found."
      );
    }

    const result = await this.coordinator.completeAdmission(
      admissionId,
      attachment.settlement,
      this.completionOperation
    );

    if (result.state !== "COMPLETED_CONFIRMED") {
      throw new Error(
        "Maintenance completion was not confirmed."
      );
    }

    this.scheduler.stop(admissionId);

    return result;
  }
}
