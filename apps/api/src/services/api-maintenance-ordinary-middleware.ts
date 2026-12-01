import { randomUUID } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ApiMaintenanceRuntime } from "./api-maintenance-runtime.js";
import { getMaintenanceRequestContext } from "./api-maintenance-request-binding.js";

/**
 * Boundary for a qualified middleware that either calls next() or sends a
 * single status(...).json(...) rejection. Its promise must cover all owned work.
 * Unsupported response operations fail closed rather than guessing settlement.
 */
export function createMaintenanceOrdinaryMiddleware(
  runtime: Pick<ApiMaintenanceRuntime, "middlewareExecution" | "coordinator">,
  workIdPrefix: string,
  handler: RequestHandler,
  reportUnresolved: (error: unknown, request: Request) => void
): RequestHandler {
  if (!workIdPrefix.trim()) throw new Error("Middleware work identifier required");

  return async (request, response, next) => {
    let continuation = false;
    let nextError: unknown;
    let terminalCount = 0;
    let status = 200;
    let body: { error: string } | undefined;
    let boundaryOpen = true;

    const facade = new Proxy(response, {
      get(target, property) {
        if (property === "status") return (code: number) => {
          if (!boundaryOpen || terminalCount || !Number.isInteger(code) || code < 400 || code > 599) {
            throw new Error("Unsupported middleware rejection status");
          }
          status = code;
          return facade;
        };
        if (property === "json") return (value: unknown) => {
          terminalCount++;
          if (!boundaryOpen || continuation || terminalCount !== 1 || !value ||
              typeof value !== "object" || Array.isArray(value) ||
              typeof (value as { error?: unknown }).error !== "string") {
            throw new Error("Unsupported middleware terminal response");
          }
          body = { error: (value as { error: string }).error };
          return facade;
        };
        if (["send", "end", "sendStatus", "write", "writeHead", "redirect", "render", "download", "sendFile"].includes(String(property))) {
          throw new Error("Unsupported middleware response method");
        }
        // Do not expose the real Response: even header/write methods can
        // release bytes before durable completion has succeeded.
        throw new Error(`Unsupported middleware response access: ${String(property)}`);
      }
    });

    try {
      getMaintenanceRequestContext(request);
      const result = await runtime.middlewareExecution.execute(
        request,
        `${workIdPrefix}:${randomUUID()}`,
        async () => {
          const pending = handler(request, facade, ((error?: unknown) => {
            if (!boundaryOpen || continuation || terminalCount) throw new Error("Middleware continued more than once or after response");
            continuation = true;
            nextError = error;
          }) as NextFunction);
          if (pending && typeof (pending as Promise<unknown>).then === "function") {
            await pending;
          }
          boundaryOpen = false;
          if (nextError !== undefined) throw nextError;
          if (continuation && terminalCount === 0) return { kind: "CONTINUE" as const };
          if (!continuation && terminalCount === 1 && body) {
            return { kind: "DEFINITIVE_REJECTION" as const, status, body };
          }
          throw new Error("Middleware did not settle to one supported outcome");
        }
      );
      if (result.kind === "CONTINUE") {
        next();
      } else if (result.kind === "DEFINITIVE_REJECTION") {
        response.status(result.status).json(result.body);
      } else {
        throw new Error("Middleware outcome unresolved");
      }
    } catch (error) {
      boundaryOpen = false;
      try {
        runtime.coordinator.markUnresolved(getMaintenanceRequestContext(request).admissionId);
      } catch { /* Missing admission is also fail-closed. */ }
      reportUnresolved(error, request);
      if (!response.headersSent) response.status(503).json({ error: "Service temporarily unavailable" });
      else if (!response.writableEnded) response.destroy();
    }
  };
}
