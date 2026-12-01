import express, {
  type Request,
  type RequestHandler,
  type Response,
  type NextFunction
} from "express";

import {
  ApiMaintenanceMiddlewareExecution
} from "./api-maintenance-middleware-execution.js";

export interface MaintenanceJsonParserOptions {
  execution: ApiMaintenanceMiddlewareExecution;
  limit: string;
  parser?: RequestHandler;
}

export function createMaintenanceJsonParser(
  options: MaintenanceJsonParserOptions
): RequestHandler {
  const parser = options.parser ?? express.json({
    limit: options.limit
  });

  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      const outcome = await options.execution.execute(
        req,
        "maintenance-json-parser",
        () =>
          new Promise<{
            kind: "CONTINUE";
          } | {
            kind: "DEFINITIVE_REJECTION";
            status: number;
            body: { error: string };
          }>((resolve, reject) => {
            let callbackCount = 0;
            let publicationScheduled = false;
            let published = false;
          
            let candidate:
              | { kind: "CONTINUE" }
              | {
                  kind: "DEFINITIVE_REJECTION";
                  status: number;
                  body: { error: string };
                }
              | undefined;
          
            let candidateError: unknown;
          
            const publish = () => {
              if (published) return;
          
              published = true;
          
              if (callbackCount !== 1) {
                reject(
                  new Error(
                    "JSON parser callback lifecycle is ambiguous."
                  )
                );
                return;
              }
          
              if (candidateError !== undefined) {
                reject(candidateError);
                return;
              }
          
              if (!candidate) {
                reject(
                  new Error(
                    "JSON parser produced no qualified outcome."
                  )
                );
                return;
              }
          
              resolve(candidate);
            };
          
            const schedulePublication = () => {
              if (publicationScheduled) return;
          
              publicationScheduled = true;
              queueMicrotask(publish);
            };
          
            try {
              parser(req, res, (error?: unknown) => {
                callbackCount += 1;
          
                if (callbackCount > 1) {
                  schedulePublication();
                  return;
                }
          
                if (error === undefined) {
                  candidate = { kind: "CONTINUE" };
                  schedulePublication();
                  return;
                }
          
                const parserError = error as {
                  status?: unknown;
                  type?: unknown;
                };
          
                if (
                  parserError.status === 400 &&
                  parserError.type === "entity.parse.failed"
                ) {
                  candidate = {
                    kind: "DEFINITIVE_REJECTION",
                    status: 400,
                    body: {
                      error: "Invalid JSON body"
                    }
                  };
                } else if (
                  parserError.status === 413 &&
                  parserError.type === "entity.too.large"
                ) {
                  candidate = {
                    kind: "DEFINITIVE_REJECTION",
                    status: 413,
                    body: {
                      error: "Request body too large"
                    }
                  };
                } else {
                  candidateError = error;
                }
          
                schedulePublication();
              });
            } catch (error) {
              candidateError = error;
              schedulePublication();
            }
          })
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
        "Unexpected maintenance JSON parser outcome."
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

