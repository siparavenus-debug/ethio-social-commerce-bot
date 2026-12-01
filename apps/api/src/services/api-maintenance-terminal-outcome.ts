import type { Request } from "express";

import {
  ApiMaintenanceMiddlewareExecution
} from "./api-maintenance-middleware-execution.js";

export type VerifiedTerminalOutcome =
  | {
      kind: "DEFINITIVE_REJECTION";
      status: number;
      body: { error: string };
      evidence: {
        operationSettled: true;
        downstreamNotStarted: true;
      };
    }
  | {
      kind: "UNRESOLVED";
    };

export class ApiMaintenanceTerminalOutcome {
  constructor(
    private readonly execution:
      ApiMaintenanceMiddlewareExecution
  ) {}

  async execute(
    request: Request,
    workId: string,
    operation: () => Promise<VerifiedTerminalOutcome>
  ): Promise<{
    status: number;
    body: { error: string };
  }> {
    const outcome = await this.execution.execute(
      request,
      workId,
      async () => {
        const result = await operation();

        if (result.kind === "UNRESOLVED") {
          return { kind: "UNRESOLVED" };
        }

        if (
          result.kind !== "DEFINITIVE_REJECTION" ||
          result.evidence?.operationSettled !== true ||
          result.evidence?.downstreamNotStarted !== true
        ) {
          return { kind: "UNRESOLVED" };
        }

        if (
          !Number.isInteger(result.status) ||
          result.status < 400 ||
          result.status > 599 ||
          typeof result.body?.error !== "string"
        ) {
          return { kind: "UNRESOLVED" };
        }

        return {
          kind: "DEFINITIVE_REJECTION",
          status: result.status,
          body: result.body
        };
      }
    );

    if (outcome.kind !== "DEFINITIVE_REJECTION") {
      throw new Error(
        "Maintenance terminal outcome is unresolved."
      );
    }

    return {
      status: outcome.status,
      body: outcome.body
    };
  }
}
