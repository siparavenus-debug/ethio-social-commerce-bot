import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";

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
  ApiMaintenanceRequestExecution
} from "../src/services/api-maintenance-request-execution.js";

import {
  ApiMaintenanceLoginExecution
} from "../src/services/api-maintenance-login-execution.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

function setup() {
  const admissionId = `login-execution-${++sequence}`;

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

  const completionOperation = vi.fn(async () => {});

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
      completionOperation
    );

  const execution =
    new ApiMaintenanceRequestExecution(
      completion,
      coordinator
    );

  const login =
    new ApiMaintenanceLoginExecution(execution);

  const request = {} as Request;

  const requestContext =
    createMaintenanceRequestContext(
      coordinator,
      attachment
    );

  bindMaintenanceRequestContext(
    request,
    requestContext
  );

  return {
    admissionId,
    coordinator,
    scheduler,
    completionOperation,
    login,
    request,
    requestContext
  };
}

const USER = {
  id: "user-1",
  merchantId: "merchant-1",
  email: "owner@example.com",
  displayName: "Owner",
  role: "OWNER"
};

describe("maintenance login execution — D2 Increment B1", () => {
  it("returns successful login only after durable completion", async () => {
    const context = setup();

    const authenticate = vi.fn(async () => USER);
    const createToken = vi.fn(() => "test-token");

    const result = await context.login.execute(
      context.request,
      { authenticate, createToken }
    );

    expect(result).toEqual({
      status: 200,
      body: {
        token: "test-token",
        user: USER
      }
    });

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(createToken).toHaveBeenCalledExactlyOnceWith(USER);

    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: "SUCCEEDED",
      registrationClosed: true,
      pendingWorkCount: 0,
      unresolvedFailureCount: 0
    });

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("returns invalid credentials only after durable completion", async () => {
    const context = setup();

    const authenticate = vi.fn(async () => null);
    const createToken = vi.fn(() => "unexpected");

    const result = await context.login.execute(
      context.request,
      { authenticate, createToken }
    );

    expect(result).toEqual({
      status: 401,
      body: {
        error: "Invalid email or password"
      }
    });

    expect(createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(context.requestContext.work.snapshot().outcome)
      .toBe("SUCCEEDED");

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("fences uncertain authentication exceptions", async () => {
    const context = setup();
    const failure = new Error("Authentication DB outcome unknown");

    const createToken = vi.fn(() => "unexpected");

    await expect(
      context.login.execute(context.request, {
        authenticate: async () => {
          throw failure;
        },
        createToken
      })
    ).rejects.toBe(failure);

    expect(createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(context.requestContext.work.snapshot()).toMatchObject({
      outcome: null,
      unresolvedFailureCount: 1
    });

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });

  it("fences token-generation exceptions", async () => {
    const context = setup();
    const failure = new Error("Token generation failed");

    await expect(
      context.login.execute(context.request, {
        authenticate: async () => USER,
        createToken: () => {
          throw failure;
        }
      })
    ).rejects.toBe(failure);

    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });

  it("withholds prepared response on uncertain durable completion", async () => {
    const context = setup();

    context.completionOperation.mockRejectedValueOnce(
      new Error("Durable completion outcome unknown")
    );

    const authenticate = vi.fn(async () => USER);
    const createToken = vi.fn(() => "prepared-token");

    await expect(
      context.login.execute(
        context.request,
        { authenticate, createToken }
      )
    ).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(createToken).toHaveBeenCalledTimes(1);

    expect(context.completionOperation).toHaveBeenCalledTimes(1);
    expect(context.scheduler.stop).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });

  it("does not repeat authentication or token generation", async () => {
    const context = setup();

    const authenticate = vi.fn(async () => USER);
    const createToken = vi.fn(() => "test-token");

    await context.login.execute(
      context.request,
      { authenticate, createToken }
    );

    await expect(
      context.login.execute(
        context.request,
        { authenticate, createToken }
      )
    ).rejects.toThrow();

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(createToken).toHaveBeenCalledTimes(1);
    expect(context.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("does not execute without a bound request context", async () => {
    const context = setup();

    const authenticate = vi.fn(async () => USER);
    const createToken = vi.fn(() => "test-token");

    await expect(
      context.login.execute({} as Request, {
        authenticate,
        createToken
      })
    ).rejects.toThrow();

    expect(authenticate).not.toHaveBeenCalled();
    expect(createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).not.toHaveBeenCalled();
  });

  it("does not resolve before durable completion finishes", async () => {
    const context = setup();

    let releaseCompletion!: () => void;

    const completionGate = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });

    context.completionOperation.mockImplementationOnce(
      async () => {
        await completionGate;
      }
    );

    let resolved = false;

    const pending = context.login.execute(
      context.request,
      {
        authenticate: async () => USER,
        createToken: () => "test-token"
      }
    ).then((result) => {
      resolved = true;
      return result;
    });

    try {
      await vi.waitFor(() => {
        expect(context.completionOperation)
          .toHaveBeenCalledTimes(1);
      });

      expect(resolved).toBe(false);
    } finally {
      releaseCompletion();
    }

    const result = await pending;

    expect(result.status).toBe(200);
    expect(resolved).toBe(true);

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("COMPLETED_CONFIRMED");
  });
});
