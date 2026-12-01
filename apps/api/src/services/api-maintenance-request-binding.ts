import type {
  Request
} from "express";

import type {
  MaintenanceRequestContext
} from "./api-maintenance-request-context.js";

const requestContexts =
  new WeakMap<Request, MaintenanceRequestContext>();

export function bindMaintenanceRequestContext(
  req: Request,
  context: MaintenanceRequestContext
): void {
  if (requestContexts.has(req)) {
    throw new Error(
      "Maintenance request context is already bound."
    );
  }

  requestContexts.set(req, context);
}

export function getMaintenanceRequestContext(
  req: Request
): MaintenanceRequestContext {
  const context = requestContexts.get(req);

  if (!context) {
    throw new Error(
      "Maintenance request context is unavailable."
    );
  }

  return context;
}
