import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  createMaintenanceRuntime
} from "../src/services/api-maintenance-runtime.js";

describe("API maintenance runtime composition", () => {
  it("constructs one shared lifecycle without database activity", () => {
    const connect = vi.fn(() => {
      throw new Error(
        "Runtime construction must not connect to PostgreSQL."
      );
    });

    const pool = {
      connect
    } as unknown as Pool;

    const coordinator =
      new ApiMaintenanceCoordinator();

    const reportUnresolvedAdmission = vi.fn();

    const runtime = createMaintenanceRuntime({
      pool,
      coordinator,
      allowedOrigins: [],
      reportUnresolvedAdmission
    });

    expect(runtime.coordinator).toBe(coordinator);

    expect(runtime.heartbeatScheduler).toBeDefined();
    expect(runtime.lifecycleAttachments).toBeDefined();
    expect(runtime.lifecycleCompletion).toBeDefined();
    expect(runtime.requestExecution).toBeDefined();
    expect(runtime.middlewareExecution).toBeDefined();
    expect(runtime.expressBridge).toBeDefined();
    expect(runtime.loginExecution).toBeDefined();

    expect(typeof runtime.admissionMiddleware).toBe(
      "function"
    );

    expect(connect).not.toHaveBeenCalled();

    expect(
      runtime.coordinator.getActiveAdmissionCount()
    ).toBe(0);

    expect(reportUnresolvedAdmission).not.toHaveBeenCalled();
  });
});