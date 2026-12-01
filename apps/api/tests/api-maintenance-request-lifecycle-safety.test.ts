import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import { EventEmitter } from "node:events";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

import {
  createMaintenanceAdmissionMiddleware
} from "../src/middleware/api-maintenance-admission.js";

import {
  getMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  let admissionSequence = 0;

  const admit = vi.fn(async () => {
    admissionSequence += 1;

    return {
      admissionId: `request-${admissionSequence}`,
      admittedGeneration: 1,
      admissionCapability: "a".repeat(64)
    };
  });

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  };

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler
    );

  const reportUnresolvedAdmission = vi.fn();

  const middleware = createMaintenanceAdmissionMiddleware({
    coordinator,
    lifecycleAttachments: attachments,
    admit,
    allowedOrigins: ["https://example.com"],
    reportUnresolvedAdmission
  });

  function createRequest() {
    return Object.assign(new EventEmitter(), {
      method: "POST",
      path: "/protected",
      headers: {}
    });
  }

  function createResponse() {
    return Object.assign(new EventEmitter(), {
      headersSent: false,
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis()
    });
  }

  return {
    coordinator,
    admit,
    scheduler,
    attachments,
    reportUnresolvedAdmission,
    middleware,
    createRequest,
    createResponse
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("maintenance request lifecycle safety", () => {
  it("isolates lifecycle contexts across concurrent requests", async () => {
    const context = setup();

    const requestA = context.createRequest();
    const requestB = context.createRequest();

    const responseA = context.createResponse();
    const responseB = context.createResponse();

    const nextA = vi.fn();
    const nextB = vi.fn();

    context.middleware(
      requestA as never,
      responseA as never,
      nextA
    );

    context.middleware(
      requestB as never,
      responseB as never,
      nextB
    );

    await flushAsync();

    expect(nextA).toHaveBeenCalledTimes(1);
    expect(nextB).toHaveBeenCalledTimes(1);

    const lifecycleA =
      getMaintenanceRequestContext(requestA as never);

    const lifecycleB =
      getMaintenanceRequestContext(requestB as never);

    expect(lifecycleA.admissionId)
      .not.toBe(lifecycleB.admissionId);

    lifecycleA.work.register("work-A");
    lifecycleB.work.register("work-B");

    expect(lifecycleA.work.snapshot().pendingWorkCount)
      .toBe(1);

    expect(lifecycleB.work.snapshot().pendingWorkCount)
      .toBe(1);

    lifecycleA.work.settle("work-A");

    expect(lifecycleA.work.snapshot().pendingWorkCount)
      .toBe(0);

    expect(lifecycleB.work.snapshot().pendingWorkCount)
      .toBe(1);
  });

  it("does not settle application work on HTTP finish", async () => {
    const context = setup();

    const request = context.createRequest();
    const response = context.createResponse();
    const next = vi.fn();

    context.middleware(
      request as never,
      response as never,
      next
    );

    await flushAsync();

    expect(next).toHaveBeenCalledTimes(1);

    const lifecycle =
      getMaintenanceRequestContext(request as never);

    lifecycle.work.register("async-work");

    response.emit("finish");

    expect(lifecycle.work.snapshot().pendingWorkCount)
      .toBe(1);

    expect(lifecycle.work.snapshot().outcome)
      .toBeNull();

    expect(
      context.coordinator.getOwnership(
        lifecycle.admissionId
      ).state
    ).toBe("PROCESSING");
  });

  it("does not settle application work on response close", async () => {
    const context = setup();

    const request = context.createRequest();
    const response = context.createResponse();
    const next = vi.fn();

    context.middleware(
      request as never,
      response as never,
      next
    );

    await flushAsync();

    const lifecycle =
      getMaintenanceRequestContext(request as never);

    lifecycle.work.register("async-work");

    response.emit("close");

    expect(lifecycle.work.snapshot().pendingWorkCount)
      .toBe(1);

    expect(lifecycle.work.snapshot().outcome)
      .toBeNull();
  });

  it("does not settle application work on request abort", async () => {
    const context = setup();

    const request = context.createRequest();
    const response = context.createResponse();
    const next = vi.fn();

    context.middleware(
      request as never,
      response as never,
      next
    );

    await flushAsync();

    const lifecycle =
      getMaintenanceRequestContext(request as never);

    lifecycle.work.register("async-work");

    request.emit("aborted");

    expect(lifecycle.work.snapshot().pendingWorkCount)
      .toBe(1);

    expect(lifecycle.work.snapshot().outcome)
      .toBeNull();
  });

  it("fails closed when context publication cannot proceed", async () => {
    const context = setup();

    const request = context.createRequest();
    const response = context.createResponse();
    const next = vi.fn();

    // Pre-bind this request to force duplicate binding failure.
    const preexistingContext = {
      admissionId: "unrelated-admission",
      work: {} as ReturnType<
        typeof getMaintenanceRequestContext
      >["work"]
    };

    const binding = await import(
      "../src/services/api-maintenance-request-binding.js"
    );

    binding.bindMaintenanceRequestContext(
      request as never,
      preexistingContext
    );

    context.middleware(
      request as never,
      response as never,
      next
    );

    await flushAsync();

    expect(next).not.toHaveBeenCalled();

    expect(response.status).toHaveBeenCalledWith(503);

    expect(
      context.coordinator.getOwnership("request-1").state
    ).toBe("UNRESOLVED");

    expect(
      context.reportUnresolvedAdmission
    ).toHaveBeenCalledWith({
      admissionId: "request-1",
      reason: "LOCAL_OWNERSHIP_FAILURE"
    });
  });

  it("does not allow unresolved ownership to register new work", async () => {
    const context = setup();

    const request = context.createRequest();
    const response = context.createResponse();
    const next = vi.fn();

    context.middleware(
      request as never,
      response as never,
      next
    );

    await flushAsync();

    const lifecycle =
      getMaintenanceRequestContext(request as never);

    context.coordinator.markUnresolved(
      lifecycle.admissionId
    );

    expect(() => {
      lifecycle.work.register("late-work");
    }).toThrow();
  });
});
