import type { Request } from "express";

import {
  ApiMaintenanceMiddlewareExecution
} from "./api-maintenance-middleware-execution.js";

export type QualifiedMaintenanceMiddleware =
  (
    request: Request,
    next: (error?: unknown) => void
  ) => Promise<void>;

export class ApiMaintenanceExpressBridge {
  constructor(
    private readonly execution:
      ApiMaintenanceMiddlewareExecution
  ) {}

  async execute(
    request: Request,
    workId: string,
    middleware: QualifiedMaintenanceMiddleware
  ): Promise<void> {
    const outcome = await this.execution.execute(
      request,
      workId,
      async () => {
        let called = false;
        let callbackError: unknown;

        await middleware(
          request,
          (error?: unknown) => {
            if (called) {
              throw new Error(
                "Maintenance middleware called next more than once."
              );
            }

            called = true;
            callbackError = error;
          }
        );

        if (!called) {
          throw new Error(
            "Maintenance middleware did not confirm continuation."
          );
        }

        if (callbackError !== undefined) {
          throw callbackError;
        }

        return { kind: "CONTINUE" as const };
      }
    );

    if (outcome.kind !== "CONTINUE") {
      throw new Error(
        "Maintenance middleware did not establish continuation."
      );
    }
  }
}
