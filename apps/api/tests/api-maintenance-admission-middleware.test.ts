import { describe, expect, it, vi } from "vitest";

import {
  createMaintenanceAdmissionMiddleware,
  isSafeMaintenanceBypass
} from "../src/middleware/api-maintenance-admission.js";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import type {
  ApiMaintenanceLifecycleAttachmentManager
} from "../src/services/api-maintenance-lifecycle-attachment.js";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

import {
  getMaintenanceRequestContext
} from "../src/services/api-maintenance-request-binding.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION = {
  admissionId: "admission-1",
  admittedGeneration: 1,
  admissionCapability: "a".repeat(64)
};

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  const admit = vi.fn(async () => ({ ...ADMISSION }));

  const next = vi.fn();

  const res = {
    headersSent: false,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis()
  };

  const reportUnresolvedAdmission = vi.fn();

  const lifecycleAttachments = {
    attach: vi.fn((admissionId: string) => ({
      admissionId,
      settlement:
        new ApiMaintenanceApplicationSettlement(admissionId)
    }))
  };

  const middleware = createMaintenanceAdmissionMiddleware({
    coordinator,
    lifecycleAttachments:
      lifecycleAttachments as unknown as
        ApiMaintenanceLifecycleAttachmentManager,
    admit,
    allowedOrigins: ["https://example.com"],
    reportUnresolvedAdmission
  });

  const request = {
    method: "POST",
    path: "/merchants",
    headers: {}
  };

  return {
    coordinator,
    admit,
    lifecycleAttachments,
    reportUnresolvedAdmission,
    next,
    res,
    middleware,
    request
  };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

describe("maintenance admission middleware", () => {
  it("allows protected execution only after durable admission", async () => {
    const context = setup();

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    expect(context.next).not.toHaveBeenCalled();

    await flushAsync();

    expect(context.admit).toHaveBeenCalledWith({
      instanceId: INSTANCE_ID,
      requestCategory: "HTTP",
      leaseSeconds: 60
    });

    expect(context.coordinator.getOwnership(
      ADMISSION.admissionId
    ).state).toBe("PROCESSING");

    expect(context.next).toHaveBeenCalledTimes(1);
    expect(context.res.status).not.toHaveBeenCalled();
  });

  it("publishes the admitted request context before next", async () => {
    const context = setup();

    context.next.mockImplementation(() => {
      const requestContext =
        getMaintenanceRequestContext(context.request as never);

      expect(requestContext.admissionId)
        .toBe(ADMISSION.admissionId);

      expect(requestContext.work.snapshot().admissionId)
        .toBe(ADMISSION.admissionId);
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).toHaveBeenCalledTimes(1);
    expect(context.res.status).not.toHaveBeenCalled();
  });

  it("fails closed when attachment identity is invalid", async () => {
    const context = setup();

    context.lifecycleAttachments.attach.mockReturnValueOnce({
      admissionId: "different-admission",
      settlement:
        new ApiMaintenanceApplicationSettlement(
          "different-admission"
        )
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

    expect(() => {
      getMaintenanceRequestContext(context.request as never);
    }).toThrow(
      "Maintenance request context is unavailable."
    );
  });
  it("blocks protected execution when admission fails", async () => {
    const context = setup();

    context.admit.mockRejectedValueOnce(
      new Error("Database unavailable")
    );

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
    expect(context.res.json).toHaveBeenCalledWith({
      error: "Maintenance admission unavailable."
    });
  });

  it("blocks protected execution when ownership registration fails", async () => {
    const context = setup();

    context.coordinator.registerAdmission({
      ...ADMISSION
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
  });

  it("bypasses static GET health", async () => {
    const context = setup();

    context.middleware(
      {
        method: "GET",
        path: "/health",
        headers: {}
      } as never,
      context.res as never,
      context.next
    );

    expect(context.admit).not.toHaveBeenCalled();
    expect(context.next).toHaveBeenCalledTimes(1);
  });

  it("does not bypass database health", () => {
    expect(isSafeMaintenanceBypass({
      method: "GET",
      path: "/health/db",
      headers: {}
    } as never)).toBe(false);
  });

  it("does not bypass ordinary API requests", () => {
    expect(isSafeMaintenanceBypass({
      method: "POST",
      path: "/merchants",
      headers: {}
    } as never)).toBe(false);
  });

  it("recognizes syntactic CORS preflight", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST"
      }
    } as never, ["https://example.com"])).toBe(true);
  });

  it("does not bypass OPTIONS without preflight headers", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {}
    } as never)).toBe(false);
  });
  it("rejects an unapproved preflight origin", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://unapproved.example",
        "access-control-request-method": "POST"
      }
    } as never, ["https://example.com"])).toBe(false);
  });

  it("rejects an unapproved preflight method", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "TRACE"
      }
    } as never, ["https://example.com"])).toBe(false);
  });

  it("rejects an unapproved preflight header", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "Authorization, X-Unsafe"
      }
    } as never, ["https://example.com"])).toBe(false);
  });

  it("accepts approved preflight headers", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "Content-Type, Authorization"
      }
    } as never, ["https://example.com"])).toBe(true);
  });

  it("does not bypass a non-GET health request", () => {
    expect(isSafeMaintenanceBypass({
      method: "POST",
      path: "/health",
      headers: {}
    } as never)).toBe(false);
  });

  it("rejects a preflight without an origin allowlist", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST"
      }
    } as never)).toBe(false);
  });

  it("rejects an OPTIONS request with only an origin", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com"
      }
    } as never, ["https://example.com"])).toBe(false);
  });

  it("rejects an OPTIONS request with malformed requested headers", () => {
    expect(isSafeMaintenanceBypass({
      method: "OPTIONS",
      path: "/merchants",
      headers: {
        origin: "https://example.com",
        "access-control-request-method": "POST",
        "access-control-request-headers": "Authorization,"
      }
    } as never, ["https://example.com"])).toBe(false);
  });

  it("reports a confirmed admission whose local ownership fails", async () => {
    const context = setup();

    context.coordinator.registerAdmission({
      ...ADMISSION
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();

    expect(context.reportUnresolvedAdmission).toHaveBeenCalledWith({
      admissionId: ADMISSION.admissionId,
      reason: "LOCAL_OWNERSHIP_FAILURE"
    });

    expect(context.res.status).toHaveBeenCalledWith(503);
  });

  it("does not report confirmed ownership failure when admission rejects", async () => {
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

    expect(context.reportUnresolvedAdmission).not.toHaveBeenCalled();
    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
  });

  it("marks registered ownership unresolved when processing transition fails", async () => {
    const context = setup();

    vi.spyOn(
      context.coordinator,
      "markProcessing"
    ).mockImplementationOnce(() => {
      throw new Error("Processing transition failed");
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(
      context.coordinator.getOwnership(
        ADMISSION.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.reportUnresolvedAdmission).toHaveBeenCalledTimes(1);
    expect(context.next).not.toHaveBeenCalled();
  });

  it("remains fail closed if unresolved admission reporting throws", async () => {
    const context = setup();

    context.coordinator.registerAdmission({
      ...ADMISSION
    });

    context.reportUnresolvedAdmission.mockImplementationOnce(() => {
      throw new Error("Diagnostic unavailable");
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
  });

  it("attaches lifecycle before protected execution", async () => {
    const context = setup();

    context.next.mockImplementation(() => {
      expect(context.lifecycleAttachments.attach)
        .toHaveBeenCalledWith(ADMISSION.admissionId);
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.lifecycleAttachments.attach).toHaveBeenCalledTimes(1);
    expect(context.next).toHaveBeenCalledTimes(1);
  });

  it("blocks execution when lifecycle attachment fails", async () => {
    const context = setup();

    context.lifecycleAttachments.attach.mockImplementationOnce(() => {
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
      context.coordinator.getOwnership(ADMISSION.admissionId).state
    ).toBe("UNRESOLVED");

    expect(context.reportUnresolvedAdmission).toHaveBeenCalledWith({
      admissionId: ADMISSION.admissionId,
      reason: "LOCAL_OWNERSHIP_FAILURE"
    });
  });

  it("does not attach lifecycle when admission rejects", async () => {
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

    expect(context.lifecycleAttachments.attach).not.toHaveBeenCalled();
    expect(context.next).not.toHaveBeenCalled();
  });

  it("does not attach lifecycle for static health", () => {
    const context = setup();

    context.request.method = "GET";
    context.request.path = "/health";

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    expect(context.lifecycleAttachments.attach).not.toHaveBeenCalled();
    expect(context.admit).not.toHaveBeenCalled();
    expect(context.next).toHaveBeenCalledTimes(1);
  });

  it("does not attach lifecycle for approved CORS preflight", () => {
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

    expect(context.lifecycleAttachments.attach).not.toHaveBeenCalled();
    expect(context.admit).not.toHaveBeenCalled();
    expect(context.next).toHaveBeenCalledTimes(1);
  });

  it("remains fail closed if attachment reporting throws", async () => {
    const context = setup();

    context.lifecycleAttachments.attach.mockImplementationOnce(() => {
      throw new Error("Attachment failed");
    });

    context.reportUnresolvedAdmission.mockImplementationOnce(() => {
      throw new Error("Reporting unavailable");
    });

    context.middleware(
      context.request as never,
      context.res as never,
      context.next
    );

    await flushAsync();

    expect(context.next).not.toHaveBeenCalled();
    expect(context.res.status).toHaveBeenCalledWith(503);
  });

});









