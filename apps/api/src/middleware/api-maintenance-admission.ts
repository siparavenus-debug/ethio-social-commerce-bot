import {
  ApiMaintenanceShutdownControl
} from "../services/api-maintenance-shutdown-control.js";

import type {
  Request,
  RequestHandler
} from "express";

import type {
  ApiMaintenanceAdmission
} from "../services/api-maintenance-admission.js";

import type {
  ApiMaintenanceLifecycleAttachmentManager
} from "../services/api-maintenance-lifecycle-attachment.js";

import {
  INITIAL_ADMISSION_LEASE_SECONDS,
  type ApiMaintenanceCoordinator
} from "../services/api-maintenance-coordinator.js";

import {
  createMaintenanceRequestContext
} from "../services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../services/api-maintenance-request-binding.js";

export type MaintenanceAdmissionOperation = (
  request: {
    instanceId: string;
    requestCategory: string;
    leaseSeconds: number;
  }
) => Promise<ApiMaintenanceAdmission>;

export interface MaintenanceAdmissionMiddlewareOptions {
  shutdownControl?: ApiMaintenanceShutdownControl;
  coordinator: ApiMaintenanceCoordinator;
  lifecycleAttachments: ApiMaintenanceLifecycleAttachmentManager;
  admit: MaintenanceAdmissionOperation;
  allowedOrigins: readonly string[];
  reportUnresolvedAdmission: (
    event: {
      admissionId: string;
      reason:
      | "LOCAL_OWNERSHIP_FAILURE"
      | "SHUTDOWN_PROCESSING_CLOSED" | "SHUTDOWN_ADMISSION_UNRESOLVED";
    }
  ) => void;
}

const ALLOWED_PREFLIGHT_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE"
]);

const ALLOWED_PREFLIGHT_HEADERS = new Set([
  "content-type",
  "authorization"
]);

export function isSafeMaintenanceBypass(
  req: Pick<Request, "method" | "path" | "headers">,
  allowedOrigins: readonly string[] = []
): boolean {
  if (
    req.method === "GET" &&
    req.path === "/health"
  ) {
    return true;
  }

  if (req.method !== "OPTIONS") {
    return false;
  }

  const origin = req.headers.origin;
  const requestedMethod =
    req.headers["access-control-request-method"];

  if (
    typeof origin !== "string" ||
    !allowedOrigins.includes(origin) ||
    typeof requestedMethod !== "string" ||
    !ALLOWED_PREFLIGHT_METHODS.has(requestedMethod)
  ) {
    return false;
  }

  const requestedHeaders =
    req.headers["access-control-request-headers"];

  if (requestedHeaders === undefined) {
    return true;
  }

  if (typeof requestedHeaders !== "string") {
    return false;
  }

  const headers = requestedHeaders.split(",");

  return headers.every((header) => {
    const normalized = header.trim().toLowerCase();

    return (
      normalized.length > 0 &&
      ALLOWED_PREFLIGHT_HEADERS.has(normalized)
    );
  });
}

export function createMaintenanceAdmissionMiddleware(
  options: MaintenanceAdmissionMiddlewareOptions
): RequestHandler {
  const shutdownControl =
    options.shutdownControl ??
    new ApiMaintenanceShutdownControl();

  return (req, res, next) => {
    if (isSafeMaintenanceBypass(req, options.allowedOrigins)) {
      next();
      return;
    }

    const pendingAdmission =
      shutdownControl.tryBeginAdmission();

    if (!pendingAdmission) {
      res.status(503).json({
        error: "Maintenance admission unavailable."
      });
      return;
    }

    void (async () => {
      let admission: ApiMaintenanceAdmission;

      try {
        admission = await options.admit({
          instanceId: options.coordinator.instanceId,
          requestCategory: "HTTP",
          leaseSeconds: INITIAL_ADMISSION_LEASE_SECONDS
        });
      } catch {
        res.status(503).json({
          error: "Maintenance admission unavailable."
        });
        return;
      }

      try {
        options.coordinator.registerAdmission(admission);

        if (!shutdownControl.isAdmissionOpen()) {
          throw new Error(
            "Protected admission closed during shutdown."
          );
        }

        options.coordinator.markProcessing(
          admission.admissionId
        );

        const attachment =
          options.lifecycleAttachments.attach(
            admission.admissionId
          );

        options.coordinator.assertProtectedExecutionEligible(
          admission.admissionId
        );

        const requestContext =
          createMaintenanceRequestContext(
            options.coordinator,
            attachment
          );

        bindMaintenanceRequestContext(
          req,
          requestContext
        );

        options.coordinator.assertProtectedExecutionEligible(
          admission.admissionId
        );
      } catch {
        try {
          options.coordinator.markUnresolved(
            admission.admissionId
          );
        } catch {
          // Ownership may never have been registered.
        }

        try {
          options.reportUnresolvedAdmission({
            admissionId: admission.admissionId,
            reason: "LOCAL_OWNERSHIP_FAILURE"
          });
        } catch {
          // Diagnostic failure must not permit execution.
        }

        res.status(503).json({
          error: "Maintenance admission unavailable."
        });
        return;
      }

      pendingAdmission.release();
      next();
    })().catch(() => {
      if (!res.headersSent) {
        res.status(503).json({
          error: "Maintenance admission unavailable."
        });
      }
    }).finally(() => {
      pendingAdmission.release();
    });
  };
}





