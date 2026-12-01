import type { Request, RequestHandler, Response } from "express";
import type { ApiMaintenanceRuntime } from "./api-maintenance-runtime.js";
import { createMaintenanceOrdinaryMiddleware } from "./api-maintenance-ordinary-middleware.js";
import { createMaintenanceOrdinaryHandler } from "./api-maintenance-ordinary-handler.js";

/**
 * Explicit route-registration adapter. It does not inspect Express internals,
 * infer completion from HTTP events, or silently wrap unknown handlers.
 *
 * Each middleware must either call next() once or issue one JSON error response.
 * The terminal handler must return a Promise that owns all its asynchronous work
 * (or explicitly registers detached work with the request work tracker).
 * Unsupported outcomes are fail-closed by the underlying boundaries.
 */
export function createMaintenanceOrdinaryRouteChain(
  runtime: Pick<ApiMaintenanceRuntime, "coordinator" | "middlewareExecution" | "requestExecution">,
  routeId: string,
  middleware: readonly RequestHandler[],
  terminalHandler: (request: Request, response: Response) => Promise<unknown>,
  reportUnresolved: (error: unknown, request: Request) => void
): RequestHandler[] {
  if (!routeId.trim()) {
    throw new Error("Protected route requires a nonempty route identifier");
  }
  if (!middleware.every((handler) => typeof handler === "function") ||
      typeof terminalHandler !== "function") {
    throw new Error("Protected route requires qualified handlers");
  }
  return [
    ...middleware.map((handler, index) =>
      createMaintenanceOrdinaryMiddleware(
        runtime,
        `${routeId}:middleware:${index}`,
        handler,
        reportUnresolved
      )
    ),
    createMaintenanceOrdinaryHandler(
      runtime,
      `${routeId}:handler`,
      terminalHandler,
      reportUnresolved
    )
  ];
}
