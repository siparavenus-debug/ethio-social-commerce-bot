import { afterEach, describe, expect, it, vi } from "vitest";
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
  ApiMaintenanceMiddlewareExecution
} from "../src/services/api-maintenance-middleware-execution.js";
import {
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";
import {
  createMaintenanceRateLimiter
} from "../src/services/api-maintenance-rate-limiter.js";
import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";
import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";
import {
  createMaintenanceOwnerActivation
} from "../src/services/api-maintenance-owner-activation.js";

const INSTANCE_ID = "123e4567-e89b-42d3-a456-426614174000";
const servers: Server[] = [];
let sequence = 0;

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

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;

  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function createFixture(options: {
  generalLimit?: number;
  outerLimit?: number;
  sharedLimit?: number;
  bindAdmission?: boolean;
  completionOperation?: () => Promise<void>;
  activate?: (
    input: { token: string; password: string }
  ) => Promise<
    | {
        status: 200;
        body: {
          message: "Merchant owner activated successfully";
        };
      }
    | {
        status: 400;
        body: { error: string };
      }
  >;
} = {}) {
  const coordinator = new ApiMaintenanceCoordinator(INSTANCE_ID);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  } as unknown as ApiMaintenanceHeartbeatScheduler;

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler
    );

  const completionOperation = vi.fn(
    options.completionOperation ?? (async () => {})
  );

  const completion = new ApiMaintenanceLifecycleCompletion(
    coordinator,
    attachments,
    scheduler,
    completionOperation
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

  const activate = vi.fn(
    options.activate ??
      (async () => ({
        status: 200 as const,
        body: {
          message:
            "Merchant owner activated successfully" as const
        }
      }))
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

  const activationHandler = createMaintenanceOwnerActivation({
    execution: requestExecution,
    activate
  });

  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    if (options.bindAdmission === false) {
      next();
      return;
    }

    const admissionId = `owner-http-${++sequence}`;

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
  app.use("/auth/activate-owner", outerLimiter);

  app.post(
    "/auth/activate-owner",
    sharedLimiter,
    activationHandler
  );

  async function start() {
    const server = app.listen(0);
    servers.push(server);

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    return `http://127.0.0.1:${address.port}`;
  }

  function request(
    baseUrl: string,
    body: Record<string, unknown> = {
      token: "valid-token",
      password: "SecurePassword123!"
    }
  ) {
    return fetch(`${baseUrl}/auth/activate-owner`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  }

  return {
    start,
    request,
    activate,
    completionOperation
  };
}

describe("maintenance OWNER activation HTTP lifecycle", () => {
  it("publishes successful activation after one completion", async () => {
    const fixture = createFixture();
    const baseUrl = await fixture.start();

    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      message: "Merchant owner activated successfully"
    });

    expect(fixture.activate).toHaveBeenCalledTimes(1);
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("settles invalid input before returning 400", async () => {
    const fixture = createFixture();
    const baseUrl = await fixture.start();

    const response = await fixture.request(baseUrl, {
      token: "",
      password: "short"
    });

    expect(response.status).toBe(400);
    expect(fixture.activate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("settles definitive invitation rejection before returning 400", async () => {
    const fixture = createFixture({
      activate: async () => ({
        status: 400,
        body: {
          error: "Invalid or expired activation invitation"
        }
      })
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(400);
    expect(fixture.activate).toHaveBeenCalledTimes(1);
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("settles shared-limiter rejection without activating", async () => {
    const fixture = createFixture({ sharedLimit: 0 });
    const baseUrl = await fixture.start();

    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(429);
    expect(fixture.activate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("withholds successful response until completion resolves", async () => {
    const gate = deferred();

    const fixture = createFixture({
      completionOperation: () => gate.promise
    });

    const baseUrl = await fixture.start();

    let settled = false;

    const pending = fixture.request(baseUrl).then(
      async response => {
        settled = true;
        return response;
      }
    );

    try {
      await vi.waitFor(() => {
        expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
      });

      expect(settled).toBe(false);
    } finally {
      gate.resolve();
    }

    const response = await pending;

    expect(response.status).toBe(200);
    expect(settled).toBe(true);
  });

  it("fails closed when durable completion fails", async () => {
    const fixture = createFixture({
      completionOperation: async () => {
        throw new Error("Completion outcome uncertain");
      }
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.activate).toHaveBeenCalledTimes(1);
    expect(fixture.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("rejects missing admission without activating", async () => {
    const fixture = createFixture({
      bindAdmission: false
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.activate).not.toHaveBeenCalled();
    expect(fixture.completionOperation).not.toHaveBeenCalled();
  });
});