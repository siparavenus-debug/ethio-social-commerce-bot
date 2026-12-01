import type { Pool } from "pg";

import {
  completeApiRequest,
  withMaintenanceRuntimeClient
} from "./api-maintenance-admission.js";

export type MaintenanceCompletionOperation = (
  admissionId: string,
  admissionCapability: string
) => Promise<void>;

export function createMaintenanceCompletionOperation(
  pool: Pool,
  assertProcessingOpen: () => void = () => {}
): MaintenanceCompletionOperation {
  return async (
    admissionId,
    admissionCapability
  ): Promise<void> => {
    assertProcessingOpen();

    await withMaintenanceRuntimeClient(
      pool,
      async (client) => {
        assertProcessingOpen();

        await completeApiRequest(client, {
          admissionId,
          admissionCapability
        });
      }
    );
  };
}
