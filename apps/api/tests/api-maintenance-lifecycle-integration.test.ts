import {
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  createMaintenanceAdmissionMiddleware
} from "../src/middleware/api-maintenance-admission.js";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import type {
  ApiMaintenanceHeartbeatScheduler
} from "../src/services/api-maintenance-heartbeat-scheduler.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION = {
  admissionId: "admission-integrated-1",
  admittedGeneration: 1,
  admissionCapability: "a".repeat(64)
};

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn(),
    isScheduled: vi.fn().mockReturnValue(true),
    isHeartbeatInFlight: vi.fn().mockReturnValue(false)
  };

  const lifecycleAttachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler
    );

  const admit = vi.fn(async () => ({ ...ADMISSION }));

  const reportUnresolvedAdmission = vi.fn();

  const next = vi.fn();

  const res = {
    headersSent: false,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis()
  };

  const request = {
    method: "POST",
    path: "/merchants",
    headers: {}
  };

  const middleware = createMaintenanceAdmissionMiddleware({
    coordinator,
    lifecycleAttachments,
    admit,
    allowedOrigins: ["https://example.com"],
    reportUnresolvedAdmission
  });

  return {
    coordinator,
    scheduler,
    lifecycleAttachments,
    admit,
    reportUnresolvedAdmission,
    next,
    res,
    request,
    middleware
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("maintenance admission lifecycle integration", () => {
  it("establishes ownership and heartbeat before protected execution", async () => {
    const context = setup();

    context.next.mockImplementation(() => {
      expect(
        context.coordinator.getOwnership(
          ADMISSION.admissionId
        ).state
      ).toBe("PROCESSING");

      expect(context.scheduler.start)
        .toHaveBeenCalledWith(ADMISSION.admissionId);

      expect(
        context.lifecycleAttachments.has(
          ADMISSION.admissionId
        )
      ).toBe(true);
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).toHaveBeenCalledTimes(1);
    expect(context.scheduler.start).toHaveBeenCalledTimes(1);
    expect(context.res.status).not.toHaveBeenCalled();
  });

  it("creates a settlement tracker for the admitted request", async () => {
    const context = setup();

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    const attachment = context.lifecycleAttachments.get(
      ADMISSION.admissionId
    );

    expect(attachment).toBeDefined();

    expect(attachment?.settlement.admissionId)
      .toBe(ADMISSION.admissionId);

    expect(attachment?.settlement.isApplicationSettled())
      .toBe(false);

    expect(context.next).toHaveBeenCalledTimes(1);
  });

  it("blocks execution and marks unresolved when heartbeat startup fails", async () => {
    const context = setup();

    context.scheduler.start.mockImplementationOnce(() => {
      throw new Error("Heartbeat startup failed");
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();

    expect(context.res.status).toHaveBeenCalledWith(503);

    expect(
      context.coordinator.getOwnership(
        ADMISSION.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.lifecycleAttachments.has(
      ADMISSION.admissionId
    )).toBe(false);

    expect(context.reportUnresolvedAdmission)
      .toHaveBeenCalledTimes(1);
  });

  it("does not attach lifecycle when durable admission rejects", async () => {
    const context = setup();

    context.admit.mockRejectedValueOnce(
      new Error("Admission unavailable")
    );

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.scheduler.start).not.toHaveBeenCalled();
    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
  });

  it("does not settle application work merely because a response ends", async () => {
    const context = setup();

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    const attachment = context.lifecycleAttachments.get(
      ADMISSION.admissionId
    );

    expect(attachment).toBeDefined();

    attachment!.settlement.registerWork("pending-work");

    // No HTTP event is connected to application settlement.
    expect(attachment!.settlement.isApplicationSettled())
      .toBe(false);

    expect(attachment!.settlement.getPendingWorkCount())
      .toBe(1);

    expect(context.coordinator.getOwnership(
      ADMISSION.admissionId
    ).state).toBe("PROCESSING");
  });

  it("does not attach lifecycle for an approved preflight", () => {
    const context = setup();

    context.request.method = "OPTIONS";
    context.request.headers = {
      origin: "https://example.com",
      "access-control-request-method": "POST"
    };

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    expect(context.admit).not.toHaveBeenCalled();
    expect(context.scheduler.start).not.toHaveBeenCalled();
    expect(context.next).toHaveBeenCalledTimes(1);
  });
});
