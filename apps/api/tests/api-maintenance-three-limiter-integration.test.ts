import { afterEach, describe, expect, it, vi } from "vitest";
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

import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>((resolve, reject) => {
          server.close(error =>
            error ? reject(error) : resolve()
          );
        })
    )
  );
});

function createFixture(options: {
  generalLimit?: number;
  outerLimit?: number;
  sharedLimit?: number;
  completionOperation?: () => Promise<void>;
  bindAdmission?: boolean;
} = {}) {
  const coordinator = new ApiMaintenanceCoordinator(INSTANCE_ID);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  } as unknown as ApiMaintenanceHeartbeatScheduler;

  const completionOperation = vi.fn(
    options.completionOperation ?? (async () => {})
  );

  const completion = new ApiMaintenanceLifecycleCompletion(
    coordinator,
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler
    ),
    scheduler,
    completionOperation
  );

  const attachments = new ApiMaintenanceLifecycleAttachmentManager(
    coordinator,
    scheduler
  );

  const lifecycleCompletion = new ApiMaintenanceLifecycleCompletion(
    coordinator,
    attachments,
    scheduler,
    completionOperation
  );

  const middlewareExecution = new ApiMaintenanceMiddlewareExecution(
    coordinator,
    lifecycleCompletion
  );

  const loginExecution = new ApiMaintenanceLoginExecution(
    new ApiMaintenanceRequestExecution(
      lifecycleCompletion,
      coordinator
    )
  );

  const generalLimiter = createMaintenanceRateLimiter({
    execution: middlewareExecution,
    windowMs: 60_000,
    limit: options.generalLimit ?? 300,
    message: { error: "General limit exceeded" },
    limiterOptions: { validate: false }
  });

  const outerLimiter = createMaintenanceRateLimiter({
    execution: middlewareExecution,
    windowMs: 60_000,
    limit: options.outerLimit ?? 10,
    message: { error: "Outer limit exceeded" },
    limiterOptions: { validate: false }
  });

  const sharedLimiter = createMaintenanceRateLimiter({
    execution: middlewareExecution,
    windowMs: 60_000,
    limit: options.sharedLimit ?? 10,
    message: { error: "Shared limit exceeded" },
    limiterOptions: { validate: false }
  });

  const authenticate = vi.fn(async () => ({
    id: "user-1",
    merchantId: "merchant-1",
    email: "owner@example.com",
    displayName: null as string | null,
    role: "OWNER",
    tokenVersion: 1
  }));

  const createToken = vi.fn(() => "test-token");

  const loginHandler = createMaintenanceMerchantLogin({
    execution: loginExecution,
    authenticate,
    createToken
  });

  const activationReached = vi.fn(
    (_req: Request, res: express.Response) =>
      res.status(200).json({ activated: false, testOnly: true })
  );

  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    if (options.bindAdmission === false) {
      next();
      return;
    }

    const admissionId = `three-limiter-${++sequence}`;

    coordinator.registerAdmission({
      admissionId,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    });

    coordinator.markProcessing(admissionId);

    const attachment = attachments.attach(admissionId);

    bindMaintenanceRequestContext(
      req,
      createMaintenanceRequestContext(
        coordinator,
        attachment
      )
    );

    next();
  });

  app.use(generalLimiter);

  app.use("/auth/login", outerLimiter);

  app.post(
    "/auth/login",
    sharedLimiter,
    loginHandler
  );

  app.post(
    "/auth/activate-owner",
    sharedLimiter,
    activationReached
  );

  async function request(
    path: string,
    body: Record<string, unknown> = {}
  ) {
    const server = app.listen(0);
    servers.push(server);

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      }
    );

    return {
      status: response.status,
      body: await response.json()
    };
  }

  return {
    request,
    authenticate,
    createToken,
    completionOperation,
    activationReached
  };
}

describe("maintenance three-limiter HTTP integration", () => {
  it("allows all three limiters and completes login once", async () => {
    const fixture = createFixture();

    const result = await fixture.request(
      "/auth/login",
      { email: "owner@example.com", password: "password" }
    );

    expect(result.status).toBe(200);
    expect(result.body.token).toBe("test-token");
    expect(result.body.user.displayName).toBeNull();
    expect(result.body.user).not.toHaveProperty("tokenVersion");

    expect(fixture.authenticate).toHaveBeenCalledTimes(1);
    expect(fixture.createToken).toHaveBeenCalledTimes(1);
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("rejects at the general limiter", async () => {
    const fixture = createFixture({ generalLimit: 0 });

    const result = await fixture.request("/auth/login");

    expect(result.status).toBe(429);
    expect(result.body.error).toBe("General limit exceeded");
    expect(fixture.authenticate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("rejects at the outer limiter", async () => {
    const fixture = createFixture({ outerLimit: 0 });

    const result = await fixture.request("/auth/login");

    expect(result.status).toBe(429);
    expect(result.body.error).toBe("Outer limit exceeded");
    expect(fixture.authenticate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("rejects at the shared limiter", async () => {
    const fixture = createFixture({ sharedLimit: 0 });

    const result = await fixture.request("/auth/login");

    expect(result.status).toBe(429);
    expect(result.body.error).toBe("Shared limit exceeded");
    expect(fixture.authenticate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("withholds the token when durable completion is uncertain", async () => {
    const fixture = createFixture({
      completionOperation: async () => {
        throw new Error("Uncertain completion");
      }
    });

    const result = await fixture.request(
      "/auth/login",
      { email: "owner@example.com", password: "password" }
    );

    expect(result.status).toBe(503);
    expect(result.body).not.toHaveProperty("token");
    expect(fixture.authenticate).toHaveBeenCalledTimes(1);
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("fails closed without admission", async () => {
    const fixture = createFixture({ bindAdmission: false });

    const result = await fixture.request(
      "/auth/login",
      { email: "owner@example.com", password: "password" }
    );

    expect(result.status).toBe(503);
    expect(fixture.authenticate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).not.toHaveBeenCalled();
  });

  it("shares the inner limiter counter with test-only activation", async () => {
    const fixture = createFixture({ sharedLimit: 1 });

    const first = await fixture.request(
      "/auth/activate-owner"
    );

    expect(first.status).toBe(200);
    expect(first.body.testOnly).toBe(true);

    const second = await fixture.request(
      "/auth/login",
      { email: "owner@example.com", password: "password" }
    );

    expect(second.status).toBe(429);
    expect(second.body.error).toBe("Shared limit exceeded");
    expect(fixture.authenticate).not.toHaveBeenCalled();
    expect(fixture.activationReached).toHaveBeenCalledTimes(1);
  });
});