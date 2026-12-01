import { randomUUID } from "node:crypto";
import type { Request, RequestHandler, Response } from "express";
import type { ApiMaintenanceRuntime } from "./api-maintenance-runtime.js";
import { getMaintenanceRequestContext } from "./api-maintenance-request-binding.js";

/**
 * Compatibility boundary for a qualified async Express terminal
 * handler. The handler's returned promise MUST own all work it starts; any
 * detached work must be registered with the maintenance request work tracker.
 * No HTTP lifecycle event is used as settlement evidence.
 */
export function createMaintenanceOrdinaryHandler(
  runtime: Pick<ApiMaintenanceRuntime, "requestExecution" | "coordinator">,
  workIdPrefix: string,
  handler: (request: Request, response: Response) => Promise<unknown>,
  reportUnresolved: (error: unknown, request: Request) => void
): RequestHandler {
  if (!workIdPrefix.trim()) throw new Error("Handler work identifier required");

  return async (request, response) => {
    try {
      const context = getMaintenanceRequestContext(request);
      runtime.coordinator.assertProtectedExecutionEligible(context.admissionId);
      const completed = await runtime.requestExecution.execute(
        request,
        `${workIdPrefix}:${randomUUID()}`,
        async () => {
          let status = 200;
          let terminalCount = 0;
          let boundaryOpen = true;
          let terminal: { kind: "JSON"; body: unknown } | { kind: "EMPTY_204" } | undefined;
          const headers = new Map<"Cache-Control" | "Pragma", string>();
          const facade = new Proxy({} as Response, {
            get(_target, property) {
              if (property === "status") return (code: number) => {
                if (!boundaryOpen || terminalCount !== 0 || !Number.isInteger(code) || code < 200 || code > 599) {
                  throw new Error("Invalid protected handler status");
                }
                status = code;
                return facade;
              };
              if (property === "setHeader") return (name: unknown, value: unknown) => {
                if (!boundaryOpen || terminalCount !== 0 || typeof name !== "string") {
                  throw new Error("Invalid protected handler header operation");
                }
                const normalized = name.toLowerCase();
                if (normalized === "cache-control" && value === "no-store") {
                  headers.set("Cache-Control", value);
                } else if (normalized === "pragma" && value === "no-cache") {
                  headers.set("Pragma", value);
                } else {
                  throw new Error("Unsupported protected handler header");
                }
                return facade;
              };
              if (property === "sendStatus") return (code: unknown) => {
                terminalCount++;
                if (!boundaryOpen || terminalCount !== 1 || code !== 204) {
                  throw new Error("Invalid protected handler empty response");
                }
                terminal = { kind: "EMPTY_204" };
                return facade;
              };
              if (property === "json") return (value: unknown) => {
                terminalCount++;
                if (!boundaryOpen || terminalCount !== 1 || value === undefined) {
                  throw new Error("Invalid protected handler terminal response");
                }
                terminal = { kind: "JSON", body: value };
                return facade;
              };
              throw new Error(`Unsupported protected handler response operation: ${String(property)}`);
            },
            set() { throw new Error("Protected handler response mutation unsupported"); }
          });
          const pending = handler(request, facade);
          if (!pending || typeof pending.then !== "function") {
            throw new Error("Protected handler must return a promise");
          }
          try {
            await pending;
          } finally {
            boundaryOpen = false;
          }
          if (terminalCount !== 1 || terminal === undefined) {
            throw new Error("Protected handler must return exactly one response");
          }
          return { status, terminal, headers };
        },
        () => "UNRESOLVED"
      );
      const { status, terminal, headers } = completed.value;
      for (const [name, value] of headers) {
        response.setHeader(name, value);
      }
      if (terminal.kind === "EMPTY_204") {
        response.status(204).end();
      } else {
        response.status(status).json(terminal.body);
      }
    } catch (error) {
      try {
        runtime.coordinator.markUnresolved(getMaintenanceRequestContext(request).admissionId);
      } catch { /* Missing admission also fails closed. */ }
      reportUnresolved(error, request);
      if (!response.headersSent) response.status(503).json({ error: "Service temporarily unavailable" });
      else if (!response.writableEnded) response.destroy();
    }
  };
}
