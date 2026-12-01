import type {
  Request,
  RequestHandler
} from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import type {
  ApiMaintenanceRequestExecution
} from "./api-maintenance-request-execution.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

export interface ProtectedRouteResult {
  readonly status: number;
  readonly body: unknown;
}

export type ProtectedRouteOperation = (
  request: Request
) => Promise<ProtectedRouteResult>;

export interface ProtectedRouteBoundaryDependencies {
  coordinator: ApiMaintenanceCoordinator;
  requestExecution: ApiMaintenanceRequestExecution;
  reportUnresolved: (
    error: unknown,
    request: Request
  ) => void;
}

function validateResult(
  result: ProtectedRouteResult
): ProtectedRouteResult {
  if (
    !result ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599 ||
    result.body === undefined
  ) {
    throw new Error(
      "Protected route returned an invalid response result."
    );
  }

  return result;
}

export function createMaintenanceProtectedRoute(
  dependencies: ProtectedRouteBoundaryDependencies,
  workId: string,
  operation: ProtectedRouteOperation
): RequestHandler {
  const {
    coordinator,
    requestExecution,
    reportUnresolved
  } = dependencies;

  if (!workId.trim()) {
    throw new Error(
      "Protected route requires a nonempty work identifier."
    );
  }

  return async (request, response) => {
    try {
      const context =
        getMaintenanceRequestContext(request);

      coordinator.assertProtectedExecutionEligible(
        context.admissionId
      );

      const result = await requestExecution.execute(
        request,
        workId,
        async () => validateResult(
          await operation(request)
        ),
        () => "UNRESOLVED"
      );

      response.status(result.value.status).json(result.value.body);
    } catch (error) {
      try {
        const context =
          getMaintenanceRequestContext(request);

        coordinator.markUnresolved(
          context.admissionId
        );
      } catch {
        // Missing admission remains fail-closed.
      }

      reportUnresolved(error, request);

      if (!response.headersSent) {
        response.status(503).json({
          error: "Service temporarily unavailable"
        });
      } else if (!response.writableEnded) {
        response.destroy();
      }
    }
  };
}