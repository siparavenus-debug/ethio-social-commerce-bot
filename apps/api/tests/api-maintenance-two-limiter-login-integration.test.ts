import { describe, expect, it, vi } from "vitest";
import express from "express";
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
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";
import {
  ApiMaintenanceLoginExecution
} from "../src/services/api-maintenance-login-execution.js";
import {
  createMaintenanceMerchantLogin
} from "../src/services/api-maintenance-merchant-login.js";
import {
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const USER = {
  id: "user-1",
  merchantId: "merchant-1",
  email: "owner@example.com",
  displayName: "Owner",
  role: "OWNER"
};

let sequence = 0;

type CompletionOperation = () => Promise<void>;

function setup(
  outerLimit = 10,
  innerLimit = 10,
  completionOperation: CompletionOperation =
    async () => {},
  bindAdmission = true
) {
  const admissionId = `two-limiter-${++sequence}`;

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

  const attachment = attachments.attach(admissionId);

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

  const loginExecution =
    new ApiMaintenanceLoginExecution(
      requestExecution
    );

  const authenticate =
    vi.fn(async () => USER);

  const createToken =
    vi.fn(() => "integration-test-token");

  const outerMessage = {
    error: "Outer login limit exceeded"
  };

  const innerMessage = {
    error: "Inner login limit exceeded"
  };

  const outerLimiter =
    createMaintenanceRateLimiter({
      execution: middlewareExecution,
      windowMs: 60_000,
      limit: outerLimit,
      message: outerMessage,
      limiterOptions: {
        validate: false
      }
    });

  const innerLimiter =
    createMaintenanceRateLimiter({
      execution: middlewareExecution,
      windowMs: 60_000,
      limit: innerLimit,
      message: innerMessage,
      limiterOptions: {
        validate: false
      }
    });

  const login =
    createMaintenanceMerchantLogin({
      execution: loginExecution,
      authenticate,
      createToken
    });

  const reached = {
    outer: vi.fn(),
    inner: vi.fn(),
    login: vi.fn()
  };

  const app = express();

  app.use(express.json());

  if (bindAdmission) {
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
  }

  app.post(
    "/auth/login",
    (req, res, next) => {
      reached.outer();
      outerLimiter(req, res, next);
    },
    (req, res, next) => {
      reached.inner();
      innerLimiter(req, res, next);
    },
    (req, res, next) => {
      reached.login();
      login(req, res, next);
    }
  );

  return {
    app,
    admissionId,
    coordinator,
    durableCompletion,
    authenticate,
    createToken,
    reached,
    outerMessage,
    innerMessage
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
    url: `http://127.0.0.1:${address.port}/auth/login`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      })
  };
}

async function postLogin(url: string) {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json"
    },
    body: JSON.stringify({
      email: USER.email,
      password: "password123"
    })
  });
}

describe(
  "maintenance two-limiter merchant login integration",
  () => {
    it("preserves admission through both limiters and completes login once", async () => {
      const context = setup();
      const server = await startServer(context.app);

      try {
        const response = await postLogin(server.url);

        expect(response.status).toBe(200);

        const body = await response.json();

        expect(body.token).toBe(
          "integration-test-token"
        );

        expect(body.user).toEqual(USER);

        expect(context.reached.outer)
          .toHaveBeenCalledOnce();

        expect(context.reached.inner)
          .toHaveBeenCalledOnce();

        expect(context.reached.login)
          .toHaveBeenCalledOnce();

        expect(context.authenticate)
          .toHaveBeenCalledOnce();

        expect(context.createToken)
          .toHaveBeenCalledOnce();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });

    it("settles outer 429 without entering the inner limiter", async () => {
      const context = setup(0, 10);
      const server = await startServer(context.app);

      try {
        const response = await postLogin(server.url);

        expect(response.status).toBe(429);

        expect(await response.json())
          .toEqual(context.outerMessage);

        expect(context.reached.outer)
          .toHaveBeenCalledOnce();

        expect(context.reached.inner)
          .not.toHaveBeenCalled();

        expect(context.reached.login)
          .not.toHaveBeenCalled();

        expect(context.authenticate)
          .not.toHaveBeenCalled();

        expect(context.createToken)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });

    it("settles inner 429 without entering authentication", async () => {
      const context = setup(10, 0);
      const server = await startServer(context.app);

      try {
        const response = await postLogin(server.url);

        expect(response.status).toBe(429);

        expect(await response.json())
          .toEqual(context.innerMessage);

        expect(context.reached.outer)
          .toHaveBeenCalledOnce();

        expect(context.reached.inner)
          .toHaveBeenCalledOnce();

        expect(context.reached.login)
          .not.toHaveBeenCalled();

        expect(context.authenticate)
          .not.toHaveBeenCalled();

        expect(context.createToken)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        await server.close();
      }
    });

    it("withholds the login response until durable completion", async () => {
      let releaseCompletion!: () => void;

      const gate = new Promise<void>((resolve) => {
        releaseCompletion = resolve;
      });

      const context = setup(
        10,
        10,
        () => gate
      );

      const server = await startServer(context.app);

      try {
        let responsePublished = false;

        const responsePromise =
          postLogin(server.url).then((response) => {
            responsePublished = true;
            return response;
          });

        await vi.waitFor(() => {
          expect(context.durableCompletion)
            .toHaveBeenCalledOnce();
        });

        expect(responsePublished).toBe(false);

        expect(ownership(context))
          .not.toBe("COMPLETED_CONFIRMED");

        releaseCompletion();

        const response = await responsePromise;

        expect(response.status).toBe(200);

        expect((await response.json()).token)
          .toBe("integration-test-token");

        expect(ownership(context))
          .toBe("COMPLETED_CONFIRMED");
      } finally {
        releaseCompletion();
        await server.close();
      }
    });

    it("fails closed when durable login completion is uncertain", async () => {
      const context = setup(
        10,
        10,
        async () => {
          throw new Error(
            "Durable completion outcome unknown"
          );
        }
      );

      const server = await startServer(context.app);

      try {
        const response = await postLogin(server.url);

        expect(response.status).toBe(503);

        const body = await response.json();

        expect(body).toEqual({
          error: "Service temporarily unavailable"
        });

        expect(JSON.stringify(body))
          .not.toContain("integration-test-token");

        expect(context.authenticate)
          .toHaveBeenCalledOnce();

        expect(context.createToken)
          .toHaveBeenCalledOnce();

        expect(context.durableCompletion)
          .toHaveBeenCalledOnce();

        expect(ownership(context))
          .toBe("UNRESOLVED");
      } finally {
        await server.close();
      }
    });

    it("rejects missing admission before either limiter reaches authentication", async () => {
      const context = setup(
        10,
        10,
        async () => {},
        false
      );

      const server = await startServer(context.app);

      try {
        const response = await postLogin(server.url);

        expect(response.status).toBe(503);

        expect(context.reached.inner)
          .not.toHaveBeenCalled();

        expect(context.reached.login)
          .not.toHaveBeenCalled();

        expect(context.authenticate)
          .not.toHaveBeenCalled();

        expect(context.createToken)
          .not.toHaveBeenCalled();

        expect(context.durableCompletion)
          .not.toHaveBeenCalled();
      } finally {
        await server.close();
      }
    });
  }
);