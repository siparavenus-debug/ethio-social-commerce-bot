import {
  afterEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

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
  createMaintenanceOwnerActivation
} from "../src/services/api-maintenance-owner-activation.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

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

function fixture(options: {
  bindAdmission?: boolean;
  completionOperation?: () => Promise<void>;
  activate?: () => Promise<{
    status: 200 | 400;
    body: { message?: string; error?: string };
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

  const durableCompletion = vi.fn(
    options.completionOperation ?? (async () => {})
  );

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler,
      durableCompletion
    );

  const execution =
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

  const handler =
    createMaintenanceOwnerActivation({
      execution,
      activate
    });

  const app = express();
  app.use(express.json());

  app.use((req, _res, next) => {
    if (options.bindAdmission === false) {
      next();
      return;
    }

    const admissionId =
      `owner-activation-${++sequence}`;

    coordinator.registerAdmission({
      admissionId,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    });

    coordinator.markProcessing(admissionId);

    const attachment =
      attachments.attach(admissionId);

    bindMaintenanceRequestContext(
      req,
      createMaintenanceRequestContext(
        coordinator,
        attachment
      )
    );

    next();
  });

  app.post("/auth/activate-owner", handler);

  async function request(
    body: Record<string, unknown>
  ) {
    const server = app.listen(0);
    servers.push(server);

    const address = server.address();

    if (!address || typeof address === "string") {
      throw new Error("Test server address unavailable");
    }

    const response = await fetch(
      `http://127.0.0.1:${address.port}/auth/activate-owner`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json"
        },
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
    activate,
    durableCompletion,
    coordinator
  };
}

describe("maintenance OWNER activation lifecycle", () => {
  const validInput = {
    token: "activation-token",
    password: "secure-password"
  };

  it("publishes success only after durable completion", async () => {
    let releaseCompletion!: () => void;

    const completionGate = new Promise<void>(
      resolve => {
        releaseCompletion = resolve;
      }
    );

    const setup = fixture({
      completionOperation: () => completionGate
    });

    let responseReceived = false;

    const pending = setup.request(validInput).then(
      result => {
        responseReceived = true;
        return result;
      }
    );

    await vi.waitFor(() => {
      expect(setup.durableCompletion)
        .toHaveBeenCalledTimes(1);
    });

    expect(responseReceived).toBe(false);

    releaseCompletion();

    const result = await pending;

    expect(result.status).toBe(200);
    expect(result.body.message).toBe(
      "Merchant owner activated successfully"
    );
    expect(setup.activate).toHaveBeenCalledTimes(1);
  });

  it("settles invalid input without activation", async () => {
    const setup = fixture();

    const result = await setup.request({
      token: "",
      password: "short"
    });

    expect(result.status).toBe(400);
    expect(setup.activate).not.toHaveBeenCalled();
    expect(setup.durableCompletion)
      .toHaveBeenCalledTimes(1);
  });

  it("preserves definitive invitation rejection", async () => {
    const setup = fixture({
      activate: async () => ({
        status: 400,
        body: {
          error: "Invalid or expired activation invitation"
        }
      })
    });

    const result = await setup.request(validInput);

    expect(result.status).toBe(400);
    expect(result.body.error).toBe(
      "Invalid or expired activation invitation"
    );
    expect(setup.durableCompletion)
      .toHaveBeenCalledTimes(1);
  });

  it("fails closed on uncertain activation operation", async () => {
    const setup = fixture({
      activate: async () => {
        throw new Error("Transaction outcome uncertain");
      }
    });

    const result = await setup.request(validInput);

    expect(result.status).toBe(503);
    expect(result.body).not.toHaveProperty("message");
    expect(setup.activate).toHaveBeenCalledTimes(1);
  });

  it("fails closed on uncertain durable completion", async () => {
    const setup = fixture({
      completionOperation: async () => {
        throw new Error("Completion uncertain");
      }
    });

    const result = await setup.request(validInput);

    expect(result.status).toBe(503);
    expect(result.body).not.toHaveProperty("message");
    expect(setup.activate).toHaveBeenCalledTimes(1);
    expect(setup.durableCompletion)
      .toHaveBeenCalledTimes(1);
  });

  it("rejects missing admission before activation", async () => {
    const setup = fixture({
      bindAdmission: false
    });

    const result = await setup.request(validInput);

    expect(result.status).toBe(503);
    expect(setup.activate).not.toHaveBeenCalled();
    expect(setup.durableCompletion)
      .not.toHaveBeenCalled();
  });
});