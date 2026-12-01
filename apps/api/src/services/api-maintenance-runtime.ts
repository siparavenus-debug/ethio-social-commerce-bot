import {
  ApiMaintenanceShutdownControl
} from "./api-maintenance-shutdown-control.js";

import type { Pool } from "pg";

import {
  admitApiRequest,
  withMaintenanceRuntimeClient
} from "./api-maintenance-admission.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

import {
  ApiMaintenanceHeartbeatScheduler
} from "./api-maintenance-heartbeat-scheduler.js";

import {
  createMaintenanceHeartbeatOperation
} from "./api-maintenance-heartbeat-adapter.js";

import {
  createMaintenanceCompletionOperation
} from "./api-maintenance-completion-adapter.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "./api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceLifecycleCompletion
} from "./api-maintenance-lifecycle-completion.js";

import {
  ApiMaintenanceRequestExecution
} from "./api-maintenance-request-execution.js";

import {
  ApiMaintenanceMiddlewareExecution
} from "./api-maintenance-middleware-execution.js";

import {
  ApiMaintenanceExpressBridge
} from "./api-maintenance-express-bridge.js";

import {
  ApiMaintenanceLoginExecution
} from "./api-maintenance-login-execution.js";

import {
  createMaintenanceAdmissionMiddleware
} from "../middleware/api-maintenance-admission.js";

import type {
  MaintenanceAdmissionMiddlewareOptions
} from "../middleware/api-maintenance-admission.js";

export interface MaintenanceRuntimeDependencies {
  pool: Pool;
  coordinator: ApiMaintenanceCoordinator;
  allowedOrigins: readonly string[];
  reportUnresolvedAdmission:
    MaintenanceAdmissionMiddlewareOptions[
      "reportUnresolvedAdmission"
    ];
}

export function createMaintenanceRuntime(
  dependencies: MaintenanceRuntimeDependencies
) {
  const {
    pool,
    coordinator,
    allowedOrigins,
    reportUnresolvedAdmission
  } = dependencies;

  const shutdownControl =
    new ApiMaintenanceShutdownControl();

  coordinator.bindShutdownControl(shutdownControl);

  const shutdownReportedAdmissionIds =
    new Set<string>();

  let shutdownReportingFailureCount = 0;

  function reportRuntimeUnresolvedAdmission(
    event: Parameters<typeof reportUnresolvedAdmission>[0]
  ): void {
    if (!shutdownControl.isShuttingDown()) {
      reportUnresolvedAdmission(event);
      return;
    }

    if (
      shutdownReportedAdmissionIds.has(event.admissionId)
    ) {
      return;
    }

    shutdownReportedAdmissionIds.add(event.admissionId);

    try {
      reportUnresolvedAdmission(event);
    } catch {
      shutdownReportingFailureCount++;
    }
  }

  coordinator.bindShutdownUnresolvedReporter(
    (admissionId) => {
      reportRuntimeUnresolvedAdmission({
        admissionId,
        reason: shutdownControl.isProcessingOpen()
          ? "SHUTDOWN_ADMISSION_UNRESOLVED"
          : "SHUTDOWN_PROCESSING_CLOSED"
      });
    }
  );

  function assertMaintenanceProcessingOpen(): void {
    if (!shutdownControl.isProcessingOpen()) {
      throw new Error(
        "Maintenance shutdown processing is closed."
      );
    }
  }

  const heartbeatOperation =
    createMaintenanceHeartbeatOperation(
      pool,
      assertMaintenanceProcessingOpen
    );

  const completionOperation =
    createMaintenanceCompletionOperation(
      pool,
      assertMaintenanceProcessingOpen
    );

  const heartbeatScheduler =
    new ApiMaintenanceHeartbeatScheduler(
      coordinator,
      heartbeatOperation
    );

  const lifecycleAttachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      heartbeatScheduler
    );

  const lifecycleCompletion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      lifecycleAttachments,
      heartbeatScheduler,
      completionOperation
    );

  const requestExecution =
    new ApiMaintenanceRequestExecution(
      lifecycleCompletion,
      coordinator
    );

  const middlewareExecution =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      lifecycleCompletion
    );

  const expressBridge =
    new ApiMaintenanceExpressBridge(
      middlewareExecution
    );

  const loginExecution =
    new ApiMaintenanceLoginExecution(
      requestExecution
    );

  const admissionMiddleware =
    createMaintenanceAdmissionMiddleware({
      shutdownControl,
      coordinator,
      lifecycleAttachments,
      allowedOrigins,
      reportUnresolvedAdmission: reportRuntimeUnresolvedAdmission,
      admit: (request) =>
        withMaintenanceRuntimeClient(
          pool,
          (client) => {
            if (!shutdownControl.isAdmissionOpen()) {
              throw new Error(
                "Protected admission closed during shutdown."
              );
            }

            return admitApiRequest(client, request);
          }
        )
    });

  function closeShutdownProcessing() {
    shutdownControl.closeProcessing();

    heartbeatScheduler.stopAll();

    const fenced =
      coordinator.fenceUnfinishedAdmissions();

    return {
      newlyFencedAdmissionCount: fenced.length,
      reportingFailureCount: shutdownReportingFailureCount
    };
  }

  function getShutdownActivitySnapshot() {
    return {
      pendingAdmissionCount:
        shutdownControl.getPendingAdmissionCount(),

      activeAdmissionCount:
        coordinator.getActiveAdmissionCount(),

      pendingApplicationWorkCount:
        lifecycleAttachments.getPendingApplicationWorkCount(),

      activeApplicationExecutionCount:
        coordinator.getActiveApplicationExecutionCount(),
      activeMaintenanceOperationCount:
        coordinator.getActiveMaintenanceOperationCount(),

      shutdownReportingFailureCount,

      unresolvedAdmissionCount:
        coordinator.getUnresolvedAdmissionCount()
    };
  }

  return {
    shutdownControl,
    getShutdownActivitySnapshot,
    closeShutdownProcessing,
    coordinator,
    heartbeatScheduler,
    lifecycleAttachments,
    lifecycleCompletion,
    requestExecution,
    middlewareExecution,
    expressBridge,
    loginExecution,
    admissionMiddleware
  };
}

export type ApiMaintenanceRuntime =
  ReturnType<typeof createMaintenanceRuntime>;