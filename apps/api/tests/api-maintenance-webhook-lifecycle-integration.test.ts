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
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";
import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";
import {
  bindMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";
import {
  createMaintenanceWebhookExecution
} from "../src/services/api-maintenance-webhook-execution.js";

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

  const promise = new Promise<void>(res => {
    resolve = res;
  });

  return { promise, resolve };
}

function createFixture(options: {
  bindAdmission?: boolean;
  completionOperation?: () => Promise<void>;
  process?: () => Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
} = {}) {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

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
    options.completionOperation ??
      (async () => {})
  );

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler,
      completionOperation
    );

  const execution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const process = vi.fn(
    options.process ??
      (async () => ({
        status: 200,
        body: { ok: true }
      }))
  );

  const handler = createMaintenanceWebhookExecution({
    execution,
    workId: "telegram-webhook",
    process
  });

  const admissionIds: string[] = [];

  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    if (options.bindAdmission === false) {
      next();
      return;
    }

    const admissionId =
      `webhook-lifecycle-${++sequence}`;

    coordinator.registerAdmission({
      admissionId,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    });

    coordinator.markProcessing(admissionId);

    const attachment = attachments.attach(
      admissionId
    );

    bindMaintenanceRequestContext(
      req,
      createMaintenanceRequestContext(
        coordinator,
        attachment
      )
    );

    admissionIds.push(admissionId);
    next();
  });

  app.post("/webhook-test", handler);

  async function start() {
    const server = app.listen(0);
    servers.push(server);

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    return `http://127.0.0.1:${address.port}`;
  }

  async function request(baseUrl: string) {
    const response = await fetch(
      `${baseUrl}/webhook-test`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
        body: JSON.stringify({
          update_id: 123
        })
      }
    );

    return {
      status: response.status,
      body: await response.json()
    };
  }

  return {
    start,
    request,
    coordinator,
    scheduler,
    completionOperation,
    process,
    admissionIds
  };
}

describe("maintenance webhook real lifecycle HTTP integration", () => {
  it("completes successful processing once", async () => {
    const fixture = createFixture();
    const baseUrl = await fixture.start();

    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true });
    expect(fixture.process).toHaveBeenCalledTimes(1);
    expect(
      fixture.completionOperation
    ).toHaveBeenCalledTimes(1);
  });

  it("completes a definitive rejection before publication", async () => {
    const fixture = createFixture({
      process: async () => ({
        status: 401,
        body: { error: "Unauthorized" }
      })
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      error: "Unauthorized"
    });
    expect(
      fixture.completionOperation
    ).toHaveBeenCalledTimes(1);
  });

  it("retains unresolved ownership after uncertain processing", async () => {
    const fixture = createFixture({
      process: async () => {
        throw new Error("Webhook outcome uncertain");
      }
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.process).toHaveBeenCalledTimes(1);
    expect(
      fixture.completionOperation
    ).not.toHaveBeenCalled();

    expect(fixture.admissionIds).toHaveLength(1);
    expect(
      fixture.coordinator.getOwnership(
        fixture.admissionIds[0]
      )
    ).toBeDefined();
  });

  it("prevents HTTP 200 after completion failure", async () => {
    const fixture = createFixture({
      completionOperation: async () => {
        throw new Error("Completion uncertain");
      }
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.process).toHaveBeenCalledTimes(1);
    expect(
      fixture.completionOperation
    ).toHaveBeenCalledTimes(1);
  });

  it("withholds response while durable completion is pending", async () => {
    const gate = deferred();

    const fixture = createFixture({
      completionOperation: () => gate.promise
    });

    const baseUrl = await fixture.start();

    let published = false;

    const pending = fixture.request(baseUrl).then(
      result => {
        published = true;
        return result;
      }
    );

    try {
      await vi.waitFor(() => {
        expect(
          fixture.completionOperation
        ).toHaveBeenCalledTimes(1);
      });

      expect(published).toBe(false);
    } finally {
      gate.resolve();
    }

    const result = await pending;

    expect(result.status).toBe(200);
    expect(published).toBe(true);
  });

  it("rejects missing admission without processing", async () => {
    const fixture = createFixture({
      bindAdmission: false
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.process).not.toHaveBeenCalled();
    expect(
      fixture.completionOperation
    ).not.toHaveBeenCalled();
  });

  it("never retries an uncertain operation", async () => {
    const fixture = createFixture({
      process: async () => {
        throw new Error("Telegram send uncertain");
      }
    });

    const baseUrl = await fixture.start();
    const response = await fixture.request(baseUrl);

    expect(response.status).toBe(503);
    expect(fixture.process).toHaveBeenCalledTimes(1);
  });
});