import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

import type {
  MaintenanceLifecycleAttachment
} from "./api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceRequestWork
} from "./api-maintenance-request-work.js";

export interface MaintenanceRequestContext {
  readonly admissionId: string;
  readonly work: ApiMaintenanceRequestWork;
}

export function createMaintenanceRequestContext(
  coordinator: ApiMaintenanceCoordinator,
  attachment: MaintenanceLifecycleAttachment
): MaintenanceRequestContext {
  if (!attachment.admissionId.trim()) {
    throw new Error(
      "Maintenance request context requires an admission identity."
    );
  }

  if (
    attachment.settlement.admissionId !==
    attachment.admissionId
  ) {
    throw new Error(
      "Maintenance request context settlement identity mismatch."
    );
  }

  coordinator.assertProtectedExecutionEligible(
    attachment.admissionId
  );

  return Object.freeze({
    admissionId: attachment.admissionId,
    work: new ApiMaintenanceRequestWork(
      coordinator,
      attachment.settlement
    )
  });
}
