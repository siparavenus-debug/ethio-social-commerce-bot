import type {
  Request,
  RequestHandler,
  Response
} from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import type {
  ApiMaintenanceRequestExecution
} from "./api-maintenance-request-execution.js";

export interface MaintenanceWebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface MaintenanceWebhookExecutionDependencies {
  execution: ApiMaintenanceRequestExecution;
  workId: string;
  process: (
    req: Request
  ) => Promise<MaintenanceWebhookResponse>;
}

export function createMaintenanceWebhookExecution(
  dependencies: MaintenanceWebhookExecutionDependencies
): RequestHandler {
  if (!dependencies.workId.trim()) {
    throw new Error(
      "Maintenance webhook work ID is required"
    );
  }

  return async (
    req: Request,
    res: Response
  ): Promise<void> => {
    try {
      getMaintenanceRequestContext(req);
    } catch {
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
      return;
    }

    try {
      const result = await dependencies.execution.execute(
        req,
        dependencies.workId,
        () => dependencies.process(req),
        () => "UNRESOLVED"
      );

      res.status(result.value.status).json(
        result.value.body
      );
    } catch {
      // Processing or durable completion may be uncertain.
      // Never retry a webhook operation here.
      if (!res.headersSent) {
        res.status(503).json({
          error: "Service temporarily unavailable"
        });
      }
    }
  };
}