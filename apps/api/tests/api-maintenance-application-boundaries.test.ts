import { describe, expect, it, vi } from "vitest";
import express from "express";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceLifecycleCompletion
} from "../src/services/api-maintenance-lifecycle-completion.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

import {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";

import {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

import {
  createMaintenanceOrdinaryRouteChain
} from "../src/services/api-maintenance-ordinary-route-chain.js";

import {
  createMaintenanceAdmissionMiddleware
} from "../src/middleware/api-maintenance-admission.js";

import {
  createMaintenanceJsonParser
} from "../src/services/api-maintenance-json-parser.js";

import {
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION_ID = "application-boundary-admission";

function setup(options: {
  denyAdmission?: boolean;
  failQuery?: boolean;
  failCompletion?: boolean;
  completionGate?: () => Promise<void>;
} = {}) {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  } as unknown as ApiMaintenanceHeartbeatScheduler;

  const lifecycleAttachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler
    );

  const admit = vi.fn(async () => {
    if (options.denyAdmission) {
      throw new Error("Injected admission denial");
    }

    return {
      admissionId: ADMISSION_ID,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    };
  });

  const durableCompletion = vi.fn(async () => {
    if (options.completionGate) {
      await options.completionGate();
    }

    if (options.failCompletion) {
      throw new Error("Injected completion failure");
    }
  });

  const query = vi.fn(async () => {
    if (options.failQuery) {
      throw new Error("Injected query failure");
    }
  });

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      lifecycleAttachments,
      scheduler,
      durableCompletion
    );

  const middlewareExecution =
    new ApiMaintenanceMiddlewareExecution(
      coordinator,
      completion
    );

  const requestExecution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const runtime = {
    coordinator,
    middlewareExecution,
    requestExecution
  };

  const reportUnresolved = vi.fn();

  const app = express();

  app.get("/health", (req, res, next) => {
    if (
      req.method !== "GET" ||
      req.path !== "/health"
    ) {
      next();
      return;
    }

    res.json({
      status: "ok",
      service: "api"
    });
  });

  app.use(
    createMaintenanceAdmissionMiddleware({
      coordinator,
      lifecycleAttachments,
      allowedOrigins: [],
      reportUnresolvedAdmission: vi.fn(),
      admit
    })
  );

  app.get(
    "/health/db",
    ...createMaintenanceOrdinaryRouteChain(
      runtime,
      "GET /health/db",
      [],
      async (_req, res) => {
        try {
          await query();

          res.json({
            status: "ok",
            service: "api",
            database: "connected"
          });
        } catch {
          res.status(503).json({
            status: "error",
            service: "api",
            database: "unavailable"
          });
        }
      },
      reportUnresolved
    )
  );

  app.use(
    createMaintenanceJsonParser({
      execution: middlewareExecution,
      limit: "100kb"
    })
  );

  app.use(
    createMaintenanceRateLimiter({
      execution: middlewareExecution,
      windowMs: 15 * 60 * 1000,
      limit: 300,
      message: {
        error: "Too many requests. Please try again later."
      }
    })
  );

  app.use(
    ...createMaintenanceOrdinaryRouteChain(
      runtime,
      "HTTP unmatched route",
      [],
      async (_req, res) => {
        res.status(404).json({
          error: "Not found"
        });
      },
      reportUnresolved
    )
  );

  return {
    app,
    admit,
    query,
    coordinator,
    durableCompletion,
    reportUnresolved,
    lifecycleAttachments
  };
}

type Context = ReturnType<typeof setup>;

function ownership(context: Context) {
  return context.coordinator
    .getOwnership(ADMISSION_ID).state;
}

function expectCompleted(context: Context) {
  expect(context.durableCompletion)
    .toHaveBeenCalledOnce();

  expect(ownership(context))
    .toBe("COMPLETED_CONFIRMED");

  const snapshot = context.lifecycleAttachments
    .get(ADMISSION_ID)!.settlement.snapshot();

  expect(snapshot.registrationClosed).toBe(true);
  expect(snapshot.pendingWorkCount).toBe(0);
  expect(snapshot.outcome).not.toBeNull();
}

async function withServer(
  context: Context,
  run: (url: string) => Promise<void>
) {
  const server = context.app.listen(0, "127.0.0.1");

  await new Promise<void>((resolve, reject) => {
    if (server.listening) {
      resolve();
      return;
    }

    server.once("listening", resolve);
    server.once("error", reject);
  });

  try {
    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

describe("M3 Step 550.9 application boundaries", () => {
  it("allows exact static GET health without admission", async () => {
    const context = setup({ denyAdmission: true });

    await withServer(context, async (url) => {
      const response = await fetch(`${url}/health`);

      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        status: "ok",
        service: "api"
      });

      expect(context.admit).not.toHaveBeenCalled();
      expect(context.query).not.toHaveBeenCalled();

      expect(context.durableCompletion)
        .not.toHaveBeenCalled();
    });
  });

  it.each([
    { method: "HEAD", path: "/health" },
    { method: "GET", path: "/health/" },
    { method: "GET", path: "/HEALTH" },
    { method: "GET", path: "/health/db" }
  ])(
    "blocks $method $path when admission fails",
    async ({ method, path }) => {
      const context = setup({ denyAdmission: true });

      await withServer(context, async (url) => {
        const response = await fetch(
          `${url}${path}`,
          { method }
        );

        expect(response.status).toBe(503);
        expect(context.admit).toHaveBeenCalledOnce();
        expect(context.query).not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();
      });
    }
  );

  it("completes successful database health work", async () => {
    const context = setup();

    await withServer(context, async (url) => {
      const response = await fetch(`${url}/health/db`);

      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        status: "ok",
        service: "api",
        database: "connected"
      });

      expect(context.admit).toHaveBeenCalledOnce();
      expect(context.query).toHaveBeenCalledOnce();

      expectCompleted(context);
    });
  });

  it("completes the owned database health failure response", async () => {
    const context = setup({ failQuery: true });

    await withServer(context, async (url) => {
      const response = await fetch(`${url}/health/db`);

      expect(response.status).toBe(503);

      expect(await response.json()).toEqual({
        status: "error",
        service: "api",
        database: "unavailable"
      });

      expect(context.query).toHaveBeenCalledOnce();

      expectCompleted(context);
    });
  });

  it("preserves unresolved database health completion", async () => {
    const context = setup({ failCompletion: true });

    await withServer(context, async (url) => {
      const response = await fetch(`${url}/health/db`);

      expect(response.status).toBe(503);

      expect(await response.json()).toEqual({
        error: "Service temporarily unavailable"
      });

      expect(context.query).toHaveBeenCalledOnce();

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context)).toBe("UNRESOLVED");

      expect(context.reportUnresolved)
        .toHaveBeenCalledOnce();
    });
  });

  it("completes unmatched admitted requests", async () => {
    const context = setup();

    await withServer(context, async (url) => {
      const response = await fetch(
        `${url}/unmatched-test-route`
      );

      expect(response.status).toBe(404);

      expect(await response.json()).toEqual({
        error: "Not found"
      });

      expect(context.admit).toHaveBeenCalledOnce();
      expect(context.query).not.toHaveBeenCalled();

      expectCompleted(context);
    });
  });

  it("preserves unresolved unmatched request completion", async () => {
    const context = setup({ failCompletion: true });

    await withServer(context, async (url) => {
      const response = await fetch(
        `${url}/unmatched-test-route`
      );

      expect(response.status).toBe(503);

      expect(await response.json()).toEqual({
        error: "Service temporarily unavailable"
      });

      expect(context.durableCompletion)
        .toHaveBeenCalledOnce();

      expect(ownership(context)).toBe("UNRESOLVED");

      expect(context.reportUnresolved)
        .toHaveBeenCalledOnce();
    });
  });

  it.each([
    { path: "/health/db", status: 200 },
    { path: "/unmatched-test-route", status: 404 }
  ])(
    "withholds $status for $path until durable completion",
    async ({ path, status }) => {
      let release!: () => void;

      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const context = setup({
        completionGate: () => gate
      });

      await withServer(context, async (url) => {
        let received = false;

        const pending = fetch(`${url}${path}`)
          .then((response) => {
            received = true;
            return response;
          });

        try {
          await vi.waitFor(() => {
            expect(context.durableCompletion)
              .toHaveBeenCalledOnce();
          });

          expect(received).toBe(false);

          expect(ownership(context))
            .not.toBe("COMPLETED_CONFIRMED");

          release();

          const response = await pending;

          expect(response.status).toBe(status);

          await response.json();

          expectCompleted(context);
        } finally {
          release();
          await pending.catch(() => undefined);
        }
      });
    }
  );
});
