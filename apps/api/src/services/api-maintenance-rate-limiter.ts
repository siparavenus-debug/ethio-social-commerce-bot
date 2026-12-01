import { randomUUID } from "node:crypto";

import type {
  NextFunction,
  Request,
  RequestHandler,
  Response
} from "express";

import {
  rateLimit,
  type Options
} from "express-rate-limit";

import {
  ApiMaintenanceMiddlewareExecution,
  type MaintenanceMiddlewareOutcome
} from "./api-maintenance-middleware-execution.js";

type Rejection = Extract<
  MaintenanceMiddlewareOutcome,
  { kind: "DEFINITIVE_REJECTION" }
>;

type PendingRequest = {
  reportRejection: () => void;
};

export interface MaintenanceRateLimiterOptions {
  execution: ApiMaintenanceMiddlewareExecution;
  windowMs: number;
  limit: number;
  message: { error: string };
  limiterOptions?: Partial<Options>;
}

export function createMaintenanceRateLimiter(
  options: MaintenanceRateLimiterOptions
): RequestHandler {
  const pending = new WeakMap<Request, PendingRequest>();
  const workId = `maintenance-rate-limiter-${randomUUID()}`;

  const limiter = rateLimit({
    ...options.limiterOptions,
    windowMs: options.windowMs,
    limit: options.limit,
    message: options.message,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skipFailedRequests: false,
    skipSuccessfulRequests: false,
    passOnStoreError: false,

    handler: (req) => {
      const request = pending.get(req);

      if (!request) {
        throw new Error(
          "Rate limiter rejection has no active maintenance request."
        );
      }

      request.reportRejection();
    }
  });

  return (
    req: Request,
    res: Response,
    next: NextFunction
  ) => {
    void (async () => {
      const outcome = await options.execution.execute(
        req,
        workId,
        () =>
          new Promise<MaintenanceMiddlewareOutcome>(
            (resolve, reject) => {
              let decision:
                MaintenanceMiddlewareOutcome | undefined;

              let decisionCount = 0;
              let executionFinished = false;
              let published = false;
              let failure: unknown;

              const publish = () => {
                if (published || !executionFinished) {
                  return;
                }

                published = true;
                pending.delete(req);

                if (failure !== undefined) {
                  reject(failure);
                  return;
                }

                if (decisionCount !== 1 || !decision) {
                  reject(
                    new Error(
                      "Rate limiter outcome is missing or ambiguous."
                    )
                  );
                  return;
                }

                resolve(decision);
              };

              const recordDecision = (
                outcome: MaintenanceMiddlewareOutcome
              ) => {
                decisionCount++;

                if (decisionCount === 1) {
                  decision = outcome;
                }

                publish();
              };

              pending.set(req, {
                reportRejection: () => {
                  const rejection: Rejection = {
                    kind: "DEFINITIVE_REJECTION",
                    status: 429,
                    body: options.message
                  };

                  recordDecision(rejection);
                }
              });

              const controlledNext: NextFunction = (
                error?: unknown
              ) => {
                if (error !== undefined) {
                  failure = error;
                  decisionCount++;
                  publish();
                  return;
                }

                recordDecision({
                  kind: "CONTINUE"
                });
              };

              try {
                Promise.resolve(
                  limiter(req, res, controlledNext)
                ).then(
                  () => {
                    executionFinished = true;
                    publish();
                  },
                  (error: unknown) => {
                    failure = error;
                    executionFinished = true;
                    publish();
                  }
                );
              } catch (error) {
                failure = error;
                executionFinished = true;
                publish();
              }
            }
          )
      );

      if (outcome.kind === "CONTINUE") {
        next();
        return;
      }

      if (outcome.kind === "DEFINITIVE_REJECTION") {
        res.status(outcome.status).json(outcome.body);
        return;
      }

      throw new Error(
        "Unresolved maintenance rate limiter outcome."
      );
    })().catch(() => {
      if (!res.headersSent) {
        res.status(503).json({
          error: "Service temporarily unavailable"
        });
      }
    });
  };
}

