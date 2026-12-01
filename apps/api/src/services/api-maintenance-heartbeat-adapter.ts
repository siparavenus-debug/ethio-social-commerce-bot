import type { Pool } from "pg";

import {
  heartbeatApiRequest,
  withMaintenanceRuntimeClient
} from "./api-maintenance-admission.js";

import type {
  MaintenanceHeartbeatOperation
} from "./api-maintenance-coordinator.js";

/**
 * Creates an injected heartbeat operation backed by the existing
 * M2 restricted maintenance runtime.
 *
 * The caller owns the pool lifecycle.
 * This adapter never creates or closes a PostgreSQL pool.
 */
export function createMaintenanceHeartbeatOperation(
  pool: Pool,
  assertProcessingOpen: () => void = () => {}
): MaintenanceHeartbeatOperation {
  return async (
    admissionId,
    admissionCapability,
    leaseSeconds
  ): Promise<Date> => {
    assertProcessingOpen();

    return withMaintenanceRuntimeClient(
      pool,
      async (client) => {
        assertProcessingOpen();

        return heartbeatApiRequest(client, {
          admissionId,
          admissionCapability,
          leaseSeconds
        });
      }
    );
  };
}
