import type {
  Request,
  RequestHandler,
  Response
} from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import {
  ApiMaintenanceRequestExecution
} from "./api-maintenance-request-execution.js";

export type OwnerActivationResponse =
  | {
      status: 200;
      body: {
        message: "Merchant owner activated successfully";
      };
    }
  | {
      status: 400;
      body: {
        error: string;
      };
    };

export interface OwnerActivationInput {
  token: string;
  password: string;
}

export interface MaintenanceOwnerActivationDependencies {
  execution: ApiMaintenanceRequestExecution;
  activate: (
    input: OwnerActivationInput
  ) => Promise<OwnerActivationResponse>;
}

export function createMaintenanceOwnerActivation(
  dependencies: MaintenanceOwnerActivationDependencies
): RequestHandler {
  return async (
    req: Request,
    res: Response
  ): Promise<void> => {
    try {
      // Admission is mandatory; never fall back.
      getMaintenanceRequestContext(req);
    } catch {
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
      return;
    }

    const token =
      typeof req.body?.token === "string"
        ? req.body.token.trim()
        : "";

    const password =
      typeof req.body?.password === "string"
        ? req.body.password
        : "";

    try {
      const result = await dependencies.execution.execute(
        req,
        "auth-owner-activation",
        async (): Promise<OwnerActivationResponse> => {
          if (!token || password.length < 8) {
            return {
              status: 400,
              body: {
                error:
                  "Valid activation token and password are required"
              }
            };
          }

          return dependencies.activate({
            token,
            password
          });
        },
        () => "UNRESOLVED"
      );

      res.status(result.value.status).json(
        result.value.body
      );
    } catch {
      // An uncertain transaction or completion must not
      // be treated as proof of rollback.
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
    }
  };
}