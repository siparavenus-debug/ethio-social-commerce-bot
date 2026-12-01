import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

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

import {
  createMaintenanceLoginHandler
} from "../src/services/api-maintenance-login-handler.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

let sequence = 0;

const USER = {
  id: "user-1",
  merchantId: "merchant-1",
  email: "owner@example.com",
  displayName: "Owner",
  role: "OWNER",
  tokenVersion: 7
};

function setup() {
  const admissionId = `login-handler-${++sequence}`;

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

  const authenticate = vi.fn(async () => USER);
  const createToken = vi.fn(() => "test-token");

  const handler = createMaintenanceLoginHandler({
    execution: login,
    authenticate,
    createToken
  });

  function makeRequest(
    body: Record<string, unknown> = {
      email: "owner@example.com",
      password: "password123"
    },
    bind = true
  ) {
    const request = { body } as Request;

    if (bind) {
      bindMaintenanceRequestContext(
        request,
        createMaintenanceRequestContext(
          coordinator,
          attachment
        )
      );
    }

    return request;
  }

  function makeResponse() {
    const response = {
      status: vi.fn(),
      json: vi.fn()
    };

    response.status.mockReturnValue(response);
    response.json.mockReturnValue(response);

    return response;
  }

  async function invoke(
    request: Request,
    response: ReturnType<typeof makeResponse>
  ) {
    await handler(
      request,
      response as unknown as Response,
      vi.fn()
    );
  }

  return {
    admissionId,
    coordinator,
    scheduler,
    completionOperation,
    authenticate,
    createToken,
    handler,
    makeRequest,
    makeResponse,
    invoke
  };
}

describe("maintenance login handler — D2 Increment B2-A", () => {
  it("rejects missing context before authentication", async () => {
    const context = setup();
    const response = context.makeResponse();

    await context.invoke(
      context.makeRequest(undefined, false),
      response
    );

    expect(response.status).toHaveBeenCalledWith(503);
    expect(context.authenticate).not.toHaveBeenCalled();
    expect(context.createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).not.toHaveBeenCalled();
  });

  it("returns HTTP 400 after settling missing credentials", async () => {
    const context = setup();
    const response = context.makeResponse();

    await context.invoke(
      context.makeRequest({
        email: "",
        password: ""
      }),
      response
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(context.authenticate).not.toHaveBeenCalled();
    expect(context.createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("returns HTTP 401 for invalid credentials", async () => {
    const context = setup();
    const response = context.makeResponse();

    context.authenticate.mockResolvedValueOnce(null);

    await context.invoke(context.makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json).toHaveBeenCalledWith({
      error: "Invalid email or password"
    });

    expect(context.createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("preserves the existing successful response contract", async () => {
    const context = setup();
    const response = context.makeResponse();

    await context.invoke(context.makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(200);

    expect(response.json).toHaveBeenCalledWith({
      token: "test-token",
      user: {
        id: USER.id,
        merchantId: USER.merchantId,
        email: USER.email,
        displayName: USER.displayName,
        role: USER.role
      }
    });

    const payload = response.json.mock.calls[0]?.[0];

    expect(payload.user).not.toHaveProperty("tokenVersion");

    expect(context.authenticate).toHaveBeenCalledWith(
      "owner@example.com",
      "password123"
    );

    expect(context.completionOperation).toHaveBeenCalledTimes(1);

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("COMPLETED_CONFIRMED");
  });

  it("returns 503 and fences uncertain authentication", async () => {
    const context = setup();
    const response = context.makeResponse();

    context.authenticate.mockRejectedValueOnce(
      new Error("Database lookup uncertain")
    );

    await context.invoke(context.makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(context.createToken).not.toHaveBeenCalled();
    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });

  it("withholds prepared success on uncertain completion", async () => {
    const context = setup();
    const response = context.makeResponse();

    context.completionOperation.mockRejectedValueOnce(
      new Error("Durable completion uncertain")
    );

    await context.invoke(context.makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.status).not.toHaveBeenCalledWith(200);

    expect(response.json).not.toHaveBeenCalledWith(
      expect.objectContaining({
        token: "test-token"
      })
    );

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });

  it("does not respond before durable completion finishes", async () => {
    const context = setup();
    const response = context.makeResponse();

    let release!: () => void;

    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    context.completionOperation.mockImplementationOnce(
      async () => {
        await gate;
      }
    );

    const pending = context.invoke(
      context.makeRequest(),
      response
    );

    try {
      await vi.waitFor(() => {
        expect(context.completionOperation)
          .toHaveBeenCalledTimes(1);
      });

      expect(response.json).not.toHaveBeenCalled();
    } finally {
      release();
    }

    await pending;

    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledTimes(1);
  });

  it("isolates concurrent login requests", async () => {
    const first = setup();
    const second = setup();

    const firstResponse = first.makeResponse();
    const secondResponse = second.makeResponse();

    await Promise.all([
      first.invoke(first.makeRequest(), firstResponse),
      second.invoke(second.makeRequest(), secondResponse)
    ]);

    expect(first.admissionId).not.toBe(second.admissionId);

    expect(firstResponse.status).toHaveBeenCalledWith(200);
    expect(secondResponse.status).toHaveBeenCalledWith(200);

    expect(first.completionOperation).toHaveBeenCalledTimes(1);
    expect(second.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("prevents duplicate authentication execution", async () => {
    const context = setup();
    const request = context.makeRequest();

    const firstResponse = context.makeResponse();
    const secondResponse = context.makeResponse();

    await context.invoke(request, firstResponse);
    await context.invoke(request, secondResponse);

    expect(firstResponse.status).toHaveBeenCalledWith(200);
    expect(secondResponse.status).toHaveBeenCalledWith(503);

    expect(context.authenticate).toHaveBeenCalledTimes(1);
    expect(context.createToken).toHaveBeenCalledTimes(1);
    expect(context.completionOperation).toHaveBeenCalledTimes(1);
  });

  it("does not release token when token generation fails", async () => {
    const context = setup();
    const response = context.makeResponse();

    context.createToken.mockImplementationOnce(() => {
      throw new Error("Token generation failed");
    });

    await context.invoke(context.makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ token: "test-token" })
    );

    expect(context.completionOperation).not.toHaveBeenCalled();

    expect(
      context.coordinator.getOwnership(context.admissionId).state
    ).toBe("UNRESOLVED");
  });
});
