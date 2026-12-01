import { describe, expect, it, vi } from "vitest";
import type {
  Request,
  Response
} from "express";

import {
  createMaintenanceProtectedRoute
} from "../src/services/api-maintenance-protected-route.js";

import type {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import type {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

function setup() {
  const status = vi.fn().mockReturnThis();
  const json = vi.fn().mockReturnThis();

  const response = {
    status,
    json,
    headersSent: false,
    writableEnded: false
  } as unknown as Response;

  const request = {} as Request;

  const coordinator = {
    assertProtectedExecutionEligible: vi.fn(),
    markUnresolved: vi.fn()
  } as unknown as ApiMaintenanceCoordinator;

  const execute = vi.fn();

  const requestExecution = {
    execute
  } as unknown as ApiMaintenanceRequestExecution;

  const reportUnresolved = vi.fn();

  return {
    request,
    response,
    status,
    json,
    coordinator,
    execute,
    reportUnresolved,
    dependencies: {
      coordinator,
      requestExecution,
      reportUnresolved
    }
  };
}

describe("maintenance protected-route boundary", () => {
  it("fails closed without an admission context", async () => {
    const context = setup();
    const operation = vi.fn();

    const handler = createMaintenanceProtectedRoute(
      context.dependencies,
      "missing-admission",
      operation
    );

    await handler(
      context.request,
      context.response,
      vi.fn()
    );

    expect(operation).not.toHaveBeenCalled();
    expect(context.execute).not.toHaveBeenCalled();
    expect(context.status).toHaveBeenCalledWith(503);
  });

  it("rejects empty work identifiers", () => {
    const context = setup();

    expect(() =>
      createMaintenanceProtectedRoute(
        context.dependencies,
        " ",
        vi.fn()
      )
    ).toThrow();
  });
});