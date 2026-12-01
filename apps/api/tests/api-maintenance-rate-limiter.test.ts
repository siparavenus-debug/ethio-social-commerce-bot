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
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup(
  limit: number,
  completionOperation: () => Promise<void> =
    async () => {}
) {
  const admissionId = `rate-limiter-${++sequence}`;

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

  const durableCompletion =
    vi.fn(completionOperation);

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

  app.get("/protected", protectedHandler);

  return {
    app,
    admissionId,
    coordinator,
    durableCompletion,
    protectedHandler
  };
}

type Setup = ReturnType<typeof setup>;

function ownership(context: Setup) {
  return context.coordinator.getOwnership(
    context.admissionId
  ).state;
}

async function startServer(
  app: ReturnType<typeof express>
) {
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

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Test server address unavailable.");
  }

  return {
    url: `http://127.0.0.1:${address.port}/protected`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      })
  };
}

describe(
  "maintenance rate limiter — B2-B2-E4-B3",
  () => {
    it("allows requests below the limit", async () => {
      const context = setup(10);
      const server = await startServer(context.app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(200);
        expect(context.protectedHandler)
          .toHaveBeenCalledOnce();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();

        expect(ownership(context)).toBe("PROCESSING");
      } finally {
        await server.close();
      }
    });

    it("returns HTTP 429 after durable completion", async () => {
      const context = setup(0);
      const server = await startServer(context.app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(429);

        expect(await response.json()).toEqual({
          error:
            "Too many requests. Please try again later."
        });

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(context.protectedHandler)
          .not.toHaveBeenCalled();

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });

    it("fails closed when durable completion fails", async () => {
      const context = setup(
        0,
        async () => {
          throw new Error(
            "Durable completion unavailable"
          );
        }
      );

      const server = await startServer(context.app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(503);

        expect(context.protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("UNRESOLVED");
      } finally {
        await server.close();
      }
    });

    it("withholds HTTP 429 while durable completion is pending", async () => {
      let releaseCompletion!: () => void;

      const completionGate = new Promise<void>((resolve) => {
        releaseCompletion = resolve;
      });

      const context = setup(
        0,
        () => completionGate
      );

      const server = await startServer(context.app);

      try {
        let responseReceived = false;

        const responsePromise = fetch(server.url).then(
          (response) => {
            responseReceived = true;
            return response;
          }
        );

        await vi.waitFor(() => {
          expect(context.durableCompletion)
            .toHaveBeenCalledOnce();
        });

        expect(responseReceived).toBe(false);

        expect(context.protectedHandler)
          .not.toHaveBeenCalled();

        expect(ownership(context))
          .not.toBe("COMPLETED_CONFIRMED");

        releaseCompletion();

        const response = await responsePromise;

        expect(response.status).toBe(429);

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        releaseCompletion();
        await server.close();
      }
    });

    it("fails closed without maintenance request context", async () => {
      const context = setup(10);

      const app = express();

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          context.coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          context.coordinator,
          completion
        );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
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
            validate: false
          }
        })
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(503);

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();
      } finally {
        await server.close();
      }
    });

    it("fails closed when the rate-limit store rejects", async () => {
      const context = setup(10);

      const failingStore = {
        increment: vi.fn(async () => {
          throw new Error("Rate-limit store unavailable");
        }),
        decrement: vi.fn(async () => {}),
        resetKey: vi.fn(async () => {})
      };

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          context.coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          context.coordinator,
          completion
        );

      const app = express();

      app.use((req, _res, next) => {
        bindMaintenanceRequestContext(
          req,
          createMaintenanceRequestContext(
            context.coordinator,
            attachments.attach(context.admissionId)
          )
        );
        next();
      });

      app.use(
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 10,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            store: failingStore,
            validate: false
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(503);

        expect(failingStore.increment)
          .toHaveBeenCalledOnce();

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();

        expect(ownership(context))
          .toBe("UNRESOLVED");
      } finally {
        await server.close();
      }
    });

    it("isolates independent admissions under one coordinator", async () => {
      const coordinator =
        new ApiMaintenanceCoordinator(INSTANCE_ID);

      const allowedId = `rate-allowed-${++sequence}`;
      const rejectedId = `rate-rejected-${++sequence}`;

      for (const admissionId of [allowedId, rejectedId]) {
        coordinator.registerAdmission({
          admissionId,
          admittedGeneration: 1,
          admissionCapability: "a".repeat(64)
        });

        coordinator.markProcessing(admissionId);
      }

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

      const allowedAttachment =
        attachments.attach(allowedId);

      const rejectedAttachment =
        attachments.attach(rejectedId);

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

      const app = express();

      app.use((req, res, next) => {
        const admissionId =
          req.headers["x-test-admission"];

        const attachment =
          admissionId === allowedId
            ? allowedAttachment
            : admissionId === rejectedId
              ? rejectedAttachment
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
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 1,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false,
            keyGenerator: () => "shared-key"
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const allowedResponse = await fetch(server.url, {
          headers: {
            "x-test-admission": allowedId
          }
        });

        expect(allowedResponse.status).toBe(200);

        const rejectedResponse = await fetch(server.url, {
          headers: {
            "x-test-admission": rejectedId
          }
        });

        expect(rejectedResponse.status).toBe(429);

        expect(protectedHandler)
          .toHaveBeenCalledOnce();

        expect(durableCompletion)
          .toHaveBeenCalledOnce();

        expect(
          coordinator.getOwnership(rejectedId).state
        ).toBe("COMPLETED_CONFIRMED");

        expect(
          coordinator.getOwnership(allowedId).state
        ).toBe("PROCESSING");
      } finally {
        await server.close();
      }
    });


    it("isolates simultaneous in-flight admissions", async () => {
      const coordinator =
        new ApiMaintenanceCoordinator(INSTANCE_ID);

      const allowedId = `concurrent-allowed-${++sequence}`;
      const rejectedId = `concurrent-rejected-${++sequence}`;

      for (const admissionId of [allowedId, rejectedId]) {
        coordinator.registerAdmission({
          admissionId,
          admittedGeneration: 1,
          admissionCapability: "a".repeat(64)
        });

        coordinator.markProcessing(admissionId);
      }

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

      const allowedAttachment =
        attachments.attach(allowedId);

      const rejectedAttachment =
        attachments.attach(rejectedId);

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

      let releaseStore!: () => void;

      const storeGate = new Promise<void>((resolve) => {
        releaseStore = resolve;
      });

      let arrivals = 0;

      const store = {
        increment: vi.fn(async () => {
          arrivals += 1;

          const requestNumber = arrivals;

          await storeGate;

          return {
            totalHits: requestNumber,
            resetTime: new Date(Date.now() + 60_000)
          };
        }),

        decrement: vi.fn(async () => {}),
        resetKey: vi.fn(async () => {})
      };

      const app = express();

      app.use((req, res, next) => {
        const admissionId =
          req.headers["x-test-admission"];

        const attachment =
          admissionId === allowedId
            ? allowedAttachment
            : admissionId === rejectedId
              ? rejectedAttachment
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
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 1,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false,
            store,
            keyGenerator: () => "shared-key"
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const allowedPromise = fetch(server.url, {
          headers: {
            "x-test-admission": allowedId
          }
        });

        const rejectedPromise = fetch(server.url, {
          headers: {
            "x-test-admission": rejectedId
          }
        });

        await vi.waitFor(() => {
          expect(store.increment)
            .toHaveBeenCalledTimes(2);
        });

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(durableCompletion)
          .not.toHaveBeenCalled();

        releaseStore();

        const [allowedResponse, rejectedResponse] =
          await Promise.all([
            allowedPromise,
            rejectedPromise
          ]);

        expect(allowedResponse.status).toBe(200);
        expect(rejectedResponse.status).toBe(429);

        expect(protectedHandler)
          .toHaveBeenCalledOnce();

        expect(durableCompletion)
          .toHaveBeenCalledOnce();

        expect(
          coordinator.getOwnership(allowedId).state
        ).toBe("PROCESSING");

        expect(
          coordinator.getOwnership(rejectedId).state
        ).toBe("COMPLETED_CONFIRMED");
      } finally {
        releaseStore();
        await server.close();
      }
    });


    it("enforces mandatory fail-closed limiter options", async () => {
      const context = setup(0);

      const unauthorizedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(418).json({
            error: "Unauthorized handler executed"
          });
        }
      );

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          context.coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          context.coordinator,
          completion
        );

      const app = express();

      app.use((req, _res, next) => {
        bindMaintenanceRequestContext(
          req,
          createMaintenanceRequestContext(
            context.coordinator,
            attachments.attach(context.admissionId)
          )
        );
        next();
      });

      app.use(
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 0,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false,
            skipFailedRequests: true,
            skipSuccessfulRequests: true,
            passOnStoreError: true,
            handler: unauthorizedHandler
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(429);

        expect(await response.json()).toEqual({
          error: "Too many requests. Please try again later."
        });

        expect(unauthorizedHandler)
          .not.toHaveBeenCalled();

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });


    it("fails closed after a delayed asynchronous store rejection", async () => {
      const context = setup(10);

      let rejectStore!: (reason: Error) => void;

      const storeGate = new Promise<{
        totalHits: number;
        resetTime: Date;
      }>((_resolve, reject) => {
        rejectStore = reject;
      });

      const store = {
        increment: vi.fn(() => storeGate),
        decrement: vi.fn(async () => {}),
        resetKey: vi.fn(async () => {})
      };

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          context.coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          context.coordinator,
          completion
        );

      const app = express();

      app.use((req, _res, next) => {
        bindMaintenanceRequestContext(
          req,
          createMaintenanceRequestContext(
            context.coordinator,
            attachments.attach(context.admissionId)
          )
        );
        next();
      });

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
            store
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      let storeRejected = false;

      try {
        let responseReceived = false;

        const responsePromise = fetch(server.url).then(
          (response) => {
            responseReceived = true;
            return response;
          }
        );

        await vi.waitFor(() => {
          expect(store.increment)
            .toHaveBeenCalledOnce();
        });

        expect(responseReceived).toBe(false);

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();

        rejectStore(
          new Error("Delayed rate-limit store failure")
        );
        storeRejected = true;

        const response = await responsePromise;

        expect(response.status).toBe(503);

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();

        expect(ownership(context))
          .toBe("UNRESOLVED");
      } finally {
        if (!storeRejected) {
          rejectStore(
            new Error("Test cleanup: release pending store")
          );
        }

        await server.close();
      }
    });


    it("does not allow passOnStoreError override", async () => {
      const context = setup(10);

      const failingStore = {
        increment: vi.fn(async () => {
          await Promise.resolve();
          throw new Error("Injected store failure");
        }),
        decrement: vi.fn(async () => {}),
        resetKey: vi.fn(async () => {})
      };

      const scheduler = {
        start: vi.fn(),
        stop: vi.fn()
      };

      const attachments =
        new ApiMaintenanceLifecycleAttachmentManager(
          context.coordinator,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler
        );

      const completion =
        new ApiMaintenanceLifecycleCompletion(
          context.coordinator,
          attachments,
          scheduler as unknown as
            ApiMaintenanceHeartbeatScheduler,
          context.durableCompletion
        );

      const execution =
        new ApiMaintenanceMiddlewareExecution(
          context.coordinator,
          completion
        );

      const app = express();

      const attachment =
        attachments.attach(context.admissionId);

      app.use((req, _res, next) => {
        bindMaintenanceRequestContext(
          req,
          createMaintenanceRequestContext(
            context.coordinator,
            attachment
          )
        );
        next();
      });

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

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(200).json({ reached: true });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const response = await fetch(server.url);

        expect(response.status).toBe(503);

        expect(await response.json()).toEqual({
          error: "Service temporarily unavailable"
        });

        expect(failingStore.increment)
          .toHaveBeenCalledOnce();

        expect(protectedHandler)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();

        expect(ownership(context))
          .toBe("UNRESOLVED");
      } finally {
        await server.close();
      }
    });


    it.each([
      {
        name: "preserves successful-request accounting despite skip override",
        firstStatus: 200,
        override: "skipSuccessfulRequests" as const
      },
      {
        name: "preserves failed-request accounting despite skip override",
        firstStatus: 400,
        override: "skipFailedRequests" as const
      }
    ])("$name", async ({ firstStatus, override }) => {
      const coordinator =
        new ApiMaintenanceCoordinator(INSTANCE_ID);

      const firstId = `skip-first-${++sequence}`;
      const secondId = `skip-second-${++sequence}`;

      for (const admissionId of [firstId, secondId]) {
        coordinator.registerAdmission({
          admissionId,
          admittedGeneration: 1,
          admissionCapability: "a".repeat(64)
        });

        coordinator.markProcessing(admissionId);
      }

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

      const firstAttachment =
        attachments.attach(firstId);

      const secondAttachment =
        attachments.attach(secondId);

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

      const app = express();

      app.use((req, res, next) => {
        const admissionId =
          req.headers["x-test-admission"];

        const attachment =
          admissionId === firstId
            ? firstAttachment
            : admissionId === secondId
              ? secondAttachment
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
        createMaintenanceRateLimiter({
          execution,
          windowMs: 60_000,
          limit: 1,
          message: {
            error: "Too many requests. Please try again later."
          },
          limiterOptions: {
            validate: false,
            keyGenerator: () => "shared-skip-key",
            [override]: true
          }
        })
      );

      const protectedHandler = vi.fn(
        (_req: Request, res: express.Response) => {
          res.status(firstStatus).json({
            reached: true
          });
        }
      );

      app.get("/protected", protectedHandler);

      const server = await startServer(app);

      try {
        const first = await fetch(server.url, {
          headers: {
            "x-test-admission": firstId
          }
        });

        expect(first.status).toBe(firstStatus);

        // Allow any response-finish accounting callback to run.
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });

        const second = await fetch(server.url, {
          headers: {
            "x-test-admission": secondId
          }
        });

        expect(second.status).toBe(429);

        expect(protectedHandler)
          .toHaveBeenCalledOnce();

        expect(durableCompletion)
          .toHaveBeenCalledOnce();

        expect(
          coordinator.getOwnership(firstId).state
        ).toBe("PROCESSING");

        expect(
          coordinator.getOwnership(secondId).state
        ).toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });

  }
);










