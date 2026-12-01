import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { Request } from "express";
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
import {
  createMaintenanceJsonParser
} from "../src/services/api-maintenance-json-parser.js";
import {
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

describe("maintenance combined HTTP — B2-B2-E4-C", () => {
  it("preserves parser ordering, rate accounting and durable rejection", async () => {
    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    const ids = [
      "combined-malformed",
      "combined-valid",
      "combined-limited"
    ];

    const scheduler = {
      start: vi.fn(),
      stop: vi.fn()
    };

    const attachments =
      new ApiMaintenanceLifecycleAttachmentManager(
        coordinator,
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler
      );

    const attachmentById = new Map(
      ids.map((admissionId) => {
        coordinator.registerAdmission({
          admissionId,
          admittedGeneration: 1,
          admissionCapability: "a".repeat(64)
        });
        coordinator.markProcessing(admissionId);

        return [
          admissionId,
          attachments.attach(admissionId)
        ] as const;
      })
    );

    const durableCompletion = vi.fn(async () => {});

    const completion =
      new ApiMaintenanceLifecycleCompletion(
        coordinator,
        attachments,
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
        durableCompletion
      );

    const execution =
      new ApiMaintenanceMiddlewareExecution(
        coordinator,
        completion
      );

    const protectedHandler = vi.fn(
      (req: Request, res: express.Response) => {
        res.status(200).json({
          reached: true,
          body: req.body
        });
      }
    );

    const app = express();

    app.use((req, res, next) => {
      const id = req.headers["x-test-admission"];

      const attachment =
        typeof id === "string"
          ? attachmentById.get(id)
          : undefined;

      if (!attachment) {
        res.status(400).json({
          error: "Unknown test admission"
        });
        return;
      }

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
      createMaintenanceJsonParser({
        execution,
        limit: "100kb"
      })
    );

    app.use(
      createMaintenanceRateLimiter({
        execution,
        windowMs: 60_000,
        limit: 1,
        message: {
          error: "Too many requests. Please try again later."
        },
        limiterOptions: {
          validate: false,
          keyGenerator: () => "combined-shared-key"
        }
      })
    );

    app.post("/protected", protectedHandler);

    const server: Server =
      app.listen(0, "127.0.0.1");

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
        throw new Error("Test server address unavailable.");
      }

      const url =
        `http://127.0.0.1:${address.port}/protected`;

      const send = (
        admissionId: string,
        body: string
      ) => fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-admission": admissionId
        },
        body
      });

      const malformed = await send(
        ids[0]!,
        '{"invalid":'
      );

      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toEqual({
        error: "Invalid JSON body"
      });

      expect(protectedHandler)
        .not.toHaveBeenCalled();

      expect(
        coordinator.getOwnership(ids[0]!).state
      ).toBe("COMPLETED_CONFIRMED");

      expect(durableCompletion)
        .toHaveBeenCalledTimes(1);

      const valid = await send(
        ids[1]!,
        JSON.stringify({ value: 1 })
      );

      expect(valid.status).toBe(200);
      expect(await valid.json()).toEqual({
        reached: true,
        body: { value: 1 }
      });

      expect(protectedHandler)
        .toHaveBeenCalledTimes(1);

      expect(
        coordinator.getOwnership(ids[1]!).state
      ).toBe("PROCESSING");

      expect(durableCompletion)
        .toHaveBeenCalledTimes(1);

      const limited = await send(
        ids[2]!,
        JSON.stringify({ value: 2 })
      );

      expect(limited.status).toBe(429);
      expect(await limited.json()).toEqual({
        error: "Too many requests. Please try again later."
      });

      expect(protectedHandler)
        .toHaveBeenCalledTimes(1);

      expect(
        coordinator.getOwnership(ids[2]!).state
      ).toBe("COMPLETED_CONFIRMED");

      expect(durableCompletion)
        .toHaveBeenCalledTimes(2);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error ? reject(error) : resolve()
        );
      });
    }
  });

  it("fails closed when the combined rate-limit store rejects", async () => {
    const admissionId = "combined-store-failure";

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
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler
      );

    const attachment = attachments.attach(admissionId);

    const durableCompletion = vi.fn(async () => {});

    const completion =
      new ApiMaintenanceLifecycleCompletion(
        coordinator,
        attachments,
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
        durableCompletion
      );

    const execution =
      new ApiMaintenanceMiddlewareExecution(
        coordinator,
        completion
      );

    const failingStore = {
      increment: vi.fn(async () => {
        await Promise.resolve();
        throw new Error("Injected combined store failure");
      }),
      decrement: vi.fn(async () => {}),
      resetKey: vi.fn(async () => {})
    };

    const protectedHandler = vi.fn(
      (_req: Request, res: express.Response) => {
        res.status(200).json({ reached: true });
      }
    );

    const app = express();

    app.use((req, _res, next) => {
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
      createMaintenanceJsonParser({
        execution,
        limit: "100kb"
      })
    );

    app.use(
      createMaintenanceRateLimiter({
        execution,
        windowMs: 60_000,
        limit: 10,
        message: {
          error: "Too many requests. Please try again later."
        },
        limiterOptions: {
          validate: false,
          store: failingStore,
          passOnStoreError: true
        }
      })
    );

    app.post("/protected", protectedHandler);

    const server: Server =
      app.listen(0, "127.0.0.1");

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
        throw new Error("Test server address unavailable.");
      }

      const response = await fetch(
        `http://127.0.0.1:${address.port}/protected`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json"
          },
          body: JSON.stringify({ value: 1 })
        }
      );

      expect(response.status).toBe(503);

      expect(await response.json()).toEqual({
        error: "Service temporarily unavailable"
      });

      expect(failingStore.increment)
        .toHaveBeenCalledOnce();

      expect(protectedHandler)
        .not.toHaveBeenCalled();

      expect(durableCompletion)
        .not.toHaveBeenCalled();

      expect(
        coordinator.getOwnership(admissionId).state
      ).toBe("UNRESOLVED");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error ? reject(error) : resolve()
        );
      });
    }
  });


  it.each([
    {
      name: "malformed JSON",
      body: '{"invalid":',
      limit: 10
    },
    {
      name: "rate-limit rejection",
      body: '{"value":1}',
      limit: 0
    }
  ])(
    "fails closed when combined durable completion fails for $name",
    async ({ body, limit }) => {
      const admissionId =
        `combined-completion-failure-${limit}`;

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

      const durableCompletion = vi.fn(async () => {
        throw new Error("Injected durable completion failure");
      });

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
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      const app = express();

      app.use((req, _res, next) => {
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
        createMaintenanceJsonParser({
          execution,
          limit: "100kb"
        })
      );

      app.use(
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false
          }
        })
      );

      app.post("/protected", protectedHandler);

      const server: Server =
        app.listen(0, "127.0.0.1");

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
          throw new Error("Test server address unavailable.");
        }

        const response = await fetch(
          `http://127.0.0.1:${address.port}/protected`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json"
            },
            body
          }
        );

        expect(response.status).toBe(503);

        expect(await response.json()).toEqual({
          error: "Service temporarily unavailable"
        });

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(durableCompletion)
          .toHaveBeenCalledOnce();

        expect(
          coordinator.getOwnership(admissionId).state
        ).toBe("UNRESOLVED");
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) =>
            error ? reject(error) : resolve()
          );
        });
      }
    }
  );


  it("isolates concurrent combined admissions during delayed completion", async () => {
    const firstId = "combined-concurrent-first";
    const secondId = "combined-concurrent-second";

    const coordinator =
      new ApiMaintenanceCoordinator(INSTANCE_ID);

    const scheduler = {
      start: vi.fn(),
      stop: vi.fn()
    };

    const attachments =
      new ApiMaintenanceLifecycleAttachmentManager(
        coordinator,
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler
      );

    const attachmentById = new Map();

    for (const admissionId of [firstId, secondId]) {
      coordinator.registerAdmission({
        admissionId,
        admittedGeneration: 1,
        admissionCapability: "a".repeat(64)
      });

      coordinator.markProcessing(admissionId);

      attachmentById.set(
        admissionId,
        attachments.attach(admissionId)
      );
    }

    let releaseFirst!: () => void;
    let signalFirstStarted!: () => void;

    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });

    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let firstCompletionStarted = false;

    const durableCompletion = vi.fn(
      async (admissionId: string) => {
        if (admissionId === firstId) {
          firstCompletionStarted = true;
          signalFirstStarted();
          await firstGate;
        }
      }
    );

    const completion =
      new ApiMaintenanceLifecycleCompletion(
        coordinator,
        attachments,
        scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
        durableCompletion
      );

    const execution =
      new ApiMaintenanceMiddlewareExecution(
        coordinator,
        completion
      );

    const protectedHandler = vi.fn(
      (_req: Request, res: express.Response) => {
        res.status(200).json({ reached: true });
      }
    );

    const app = express();

    app.use((req, res, next) => {
      const id = req.headers["x-test-admission"];

      const attachment =
        typeof id === "string"
          ? attachmentById.get(id)
          : undefined;

      if (!attachment) {
        res.status(400).json({
          error: "Unknown test admission"
        });
        return;
      }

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
      createMaintenanceJsonParser({
        execution,
        limit: "100kb"
      })
    );

    app.use(
      createMaintenanceRateLimiter({
        execution,
        windowMs: 60_000,
        limit: 0,
        message: {
          error: "Too many requests. Please try again later."
        },
        limiterOptions: {
          validate: false
        }
      })
    );

    app.post("/protected", protectedHandler);

    const server: Server =
      app.listen(0, "127.0.0.1");

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }

      server.once("listening", resolve);
      server.once("error", reject);
    });

    let firstRequest: Promise<Response> | undefined;

    try {
      const address = server.address();

      if (!address || typeof address === "string") {
        throw new Error("Test server address unavailable.");
      }

      const url =
        `http://127.0.0.1:${address.port}/protected`;

      const send = (admissionId: string, body: string) =>
        fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-test-admission": admissionId
          },
          body
        });

      firstRequest = send(firstId, '{"invalid":');

      await firstStarted;

      expect(firstCompletionStarted).toBe(true);

      expect(
        coordinator.getOwnership(firstId).state
      ).not.toBe("COMPLETED_CONFIRMED");

      const second = await send(
        secondId,
        JSON.stringify({ value: 2 })
      );

      expect(second.status).toBe(429);

      expect(await second.json()).toEqual({
        error: "Too many requests. Please try again later."
      });

      expect(
        coordinator.getOwnership(secondId).state
      ).toBe("COMPLETED_CONFIRMED");

      expect(
        coordinator.getOwnership(firstId).state
      ).not.toBe("COMPLETED_CONFIRMED");

      expect(protectedHandler)
        .not.toHaveBeenCalled();

      releaseFirst();

      const first = await firstRequest;

      expect(first.status).toBe(400);

      expect(await first.json()).toEqual({
        error: "Invalid JSON body"
      });

      expect(
        coordinator.getOwnership(firstId).state
      ).toBe("COMPLETED_CONFIRMED");

      expect(
        coordinator.getOwnership(secondId).state
      ).toBe("COMPLETED_CONFIRMED");

      expect(durableCompletion)
        .toHaveBeenCalledTimes(2);

      expect(protectedHandler)
        .not.toHaveBeenCalled();
    } finally {
      releaseFirst();

      if (firstRequest) {
        await firstRequest.catch(() => undefined);
      }

      await new Promise<void>((resolve, reject) => {
        server.close((error) =>
          error ? reject(error) : resolve()
        );
      });
    }
  });

});



