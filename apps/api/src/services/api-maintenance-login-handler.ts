import type {
  Request,
  RequestHandler,
  Response
} from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import {
  ApiMaintenanceLoginExecution
} from "./api-maintenance-login-execution.js";

export interface MaintenanceLoginUser {
  id: string;
  merchantId: string;
  email: string;
  displayName: string | null;
  role: string;
}

export interface MaintenanceLoginHandlerDependencies<
  User extends MaintenanceLoginUser
> {
  execution: ApiMaintenanceLoginExecution;
  authenticate: (
    email: string,
    password: string
  ) => Promise<User | null>;
  createToken: (user: User) => string;
}

export function createMaintenanceLoginHandler<
  User extends MaintenanceLoginUser
>(
  dependencies: MaintenanceLoginHandlerDependencies<User>
): RequestHandler {
  return async (
    req: Request,
    res: Response
  ): Promise<void> => {
    try {
      // Mandatory: no legacy fallback.
      getMaintenanceRequestContext(req);
    } catch {
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
      return;
    }

    const email =
      typeof req.body?.email === "string"
        ? req.body.email.trim()
        : "";

    const password =
      typeof req.body?.password === "string"
        ? req.body.password
        : "";

    try {
      const result = await dependencies.execution.execute(
        req,
        {
          authenticate: async () => {
            if (!email || !password) {
              return null;
            }

            return dependencies.authenticate(
              email,
              password
            );
          },
          createToken: dependencies.createToken
        }
      );

      if (!email || !password) {
        res.status(400).json({
          error: "Email and password are required"
        });
        return;
      }

      if (result.status === 401) {
        res.status(401).json(result.body);
        return;
      }

      const user = result.body.user;

      res.status(200).json({
        token: result.body.token,
        user: {
          id: user.id,
          merchantId: user.merchantId,
          email: user.email,
          displayName: user.displayName,
          role: user.role
        }
      });
    } catch {
      // Do not classify uncertain execution as settled.
      // The execution adapter owns unresolved fencing.
      res.status(503).json({
        error: "Service temporarily unavailable"
      });
    }
  };
}
