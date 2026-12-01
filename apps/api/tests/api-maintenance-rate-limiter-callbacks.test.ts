import { describe, expect, it, vi } from "vitest";
import express from "express";
import type {
  NextFunction,
  Request,
  RequestHandler,
  Response
} from "express";
import type { Server } from "node:http";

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
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

import {
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";

const limiterBehavior = vi.hoisted(() => ({
  mode: "duplicate" as "duplicate" | "error"
}));

vi.mock("express-rate-limit", () => ({
  rateLimit: () => {
    const handler: RequestHandler = (
      _req,
      _res,
      next
    ) => {
      next();

      if (limiterBehavior.mode === "duplicate") {
        next();
      } else {
        next(new Error("Conflicting callback"));
      }
    };

    return handler;
  }
}));

import {
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

async function startServer(app: ReturnType<typeof express>) {
  const server: Server = app.listen(0, "127.0.0.1");

  await new Promise<void>((resolve, reject) => {
    if (server.listening) {
      resolve();
      return;
    }

    server.once("listening", resolve);
    server.once("error", reject);
  });

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Test server address unavailable.");
  }

  return {
    url: `http://127.0.0.1:${address.port}/protected`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error ? reject(error) : resolve()
        );
      })
  };
}

describe(
  "maintenance rate limiter — conflicting callbacks",
  () => {
    it.each([
      {
        name: "duplicate next callbacks",
        mode: "duplicate" as const
      },
      {
        name: "next followed by next(error)",
        mode: "error" as const
      }
    ])("fails closed for $name", async ({ mode }) => {
      limiterBehavior.mode = mode;

      const admissionId =
        `rate-callback-${++sequence}`;

      const coordinator =
        new ApiMaintenanceCoordinator(INSTANCE_ID);

      coordinator.registerAdmission({
        admissionId,
        admittedGeneration: 1,
        admissionCapability: "a".repeat(64)
      });

      coordinator.markProcessing(admissionId);

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const attachment =
        attachments.attach(admissionId);

      const durableCompletion = vi.fn(async () => {});

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          coordinator,
          completion
        );

      const protectedHandler = vi.fn(
        (_req: Request, res: Response) => {
          res.status(200).json({ reached: true });
        }
      );

      const app = express();

      app.use((req, _res, next: NextFunction) => {
        bindMaintenanceRequestContext(
          req,
          createMaintenanceRequestContext(
            coordinator,
            attachment
          )
        );

        next();
      });

      app.use(
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 1,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false
          }
        })
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(503);

        expect(await response.json()).toEqual({
          error: "Service temporarily unavailable"
        });

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(durableCompletion)
          .not.toHaveBeenCalled();

        expect(
          coordinator.getOwnership(admissionId).state
        ).toBe("UNRESOLVED");
      } finally {
        await server.close();
      }
    });
  }
);
