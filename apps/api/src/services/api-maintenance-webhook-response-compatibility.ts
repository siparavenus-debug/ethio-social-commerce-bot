import { randomUUID } from "node:crypto";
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

export interface CapturedWebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

export type CompatibleWebhookHandler = (
  req: Request,
  res: Response
) => Promise<void>;

export interface WebhookCompatibilityDependencies {
  execution: ApiMaintenanceRequestExecution;
  workIdPrefix: string;
  handler: CompatibleWebhookHandler;
}

function captureWebhookResponse(
  handler: CompatibleWebhookHandler,
  req: Request
): Promise<CapturedWebhookResponse> {
  let status = 200;
  let response: CapturedWebhookResponse | undefined;
  let terminalAttempts = 0;

  const facade = new Proxy(
    {} as Response,
    {
      get(_target, property) {
        if (property === "status") {
          return (code: number): Response => {
            if (
              terminalAttempts !== 0 ||
              !Number.isInteger(code) ||
              code < 100 ||
              code > 599
            ) {
              throw new Error(
                "Invalid webhook response status"
              );
            }

            status = code;
            return facade;
          };
        }

        if (property === "json") {
          return (
            body: Record<string, unknown>
          ): Response => {
            terminalAttempts++;

            if (
              terminalAttempts !== 1 ||
              body === null ||
              typeof body !== "object" ||
              Array.isArray(body)
            ) {
              throw new Error(
                "Invalid webhook terminal response"
              );
            }

            response = { status, body };
            return facade;
          };
        }

        throw new Error(
          "Unsupported webhook response operation"
        );
      },

      set() {
        throw new Error(
          "Webhook response mutation unsupported"
        );
      }
    }
  );

  return (async () => {
    const pending = handler(req, facade);

    if (
      !pending ||
      typeof pending.then !== "function"
    ) {
      throw new Error(
        "Webhook handler must return a Promise"
      );
    }

    await pending;

    if (
      terminalAttempts !== 1 ||
      response === undefined
    ) {
      throw new Error(
        "Webhook handler requires one terminal response"
      );
    }

    return response;
  })();
}

export function createMaintenanceWebhookResponseCompatibility(
  dependencies: WebhookCompatibilityDependencies
): RequestHandler {
  if (!dependencies.workIdPrefix.trim()) {
    throw new Error(
      "Webhook work ID prefix is required"
    );
  }

  return async (req, res): Promise<void> => {
    try {
      getMaintenanceRequestContext(req);
    } catch {
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
      return;
    }

    try {
      const result =
        await dependencies.execution.execute(
          req,
          `${dependencies.workIdPrefix}:${randomUUID()}`,
          () => captureWebhookResponse(
            dependencies.handler,
            req
          ),
          () => "UNRESOLVED"
        );

      res.status(result.value.status).json(
        result.value.body
      );
    } catch {
      // Do not retry uncertain application work.
      // Never publish a captured definitive response
      // when execution or completion failed.
      if (!res.headersSent) {
        res.status(503).json({
          error: "Service temporarily unavailable"
        });
      }
    }
  };
}