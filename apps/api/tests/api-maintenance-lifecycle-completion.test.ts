import {
  describe,
  expect,
  it,
  vi
} from "vitest";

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

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION = {
  admissionId: "completion-integration-1",
  admittedGeneration: 1,
  admissionCapability: "a".repeat(64)
};

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({ ...ADMISSION });
  coordinator.markProcessing(ADMISSION.admissionId);

  const scheduler = {
    start: vi.fn(),
    stop: vi.fn()
  };

  const attachments =
    new ApiMaintenanceLifecycleAttachmentManager(
      coordinator,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler
    );

  const attachment = attachments.attach(
    ADMISSION.admissionId
  );

  const completionOperation = vi.fn(async () => {});

  const completion =
    new ApiMaintenanceLifecycleCompletion(
      coordinator,
      attachments,
      scheduler as unknown as ApiMaintenanceHeartbeatScheduler,
      completionOperation
    );

  return {
    coordinator,
    scheduler,
    attachments,
    attachment,
    completionOperation,
    completion
  };
}

describe("maintenance lifecycle completion", () => {
  it("requires explicit application settlement", async () => {
    const context = setup();

    await expect(
      context.completion.complete(ADMISSION.admissionId)
    ).rejects.toThrow(
      "Application settlement is not confirmed."
    );

    expect(context.completionOperation).not.toHaveBeenCalled();
    expect(context.scheduler.stop).not.toHaveBeenCalled();
  });

  it("rejects outstanding application work", async () => {
    const context = setup();

    context.attachment.settlement.registerWork("work-1");

    expect(() => {
      context.attachment.settlement.closeRegistration();

    context.attachment.settlement.signalApplicationSettled(
        "SUCCEEDED"
      );
    }).toThrow("Application work remains outstanding.");

    await expect(
      context.completion.complete(ADMISSION.admissionId)
    ).rejects.toThrow();

    expect(context.completionOperation).not.toHaveBeenCalled();
  });

  it("completes only after all registered work settles", async () => {
    const context = setup();

    context.attachment.settlement.registerWork("work-1");
    context.attachment.settlement.settleWork("work-1");

    context.attachment.settlement.closeRegistration();

    context.attachment.settlement.signalApplicationSettled(
      "SUCCEEDED"
    );

    const result = await context.completion.complete(
      ADMISSION.admissionId
    );

    expect(result.state).toBe("COMPLETED_CONFIRMED");

    expect(context.completionOperation).toHaveBeenCalledWith(
      ADMISSION.admissionId,
      ADMISSION.admissionCapability
    );

    expect(context.scheduler.stop).toHaveBeenCalledWith(
      ADMISSION.admissionId
    );
  });

  it("accepts explicitly failed application settlement", async () => {
    const context = setup();

    context.attachment.settlement.closeRegistration();

    context.attachment.settlement.signalApplicationSettled(
      "FAILED"
    );

    const result = await context.completion.complete(
      ADMISSION.admissionId
    );

    expect(result.state).toBe("COMPLETED_CONFIRMED");
  });

  it("preserves unresolved state after uncertain durable completion", async () => {
    const context = setup();

    context.attachment.settlement.closeRegistration();

    context.attachment.settlement.signalApplicationSettled(
      "SUCCEEDED"
    );

    context.completionOperation.mockRejectedValueOnce(
      new Error("Database completion outcome unknown")
    );

    await expect(
      context.completion.complete(ADMISSION.admissionId)
    ).rejects.toThrow(
      "Maintenance durable completion outcome is unresolved."
    );

    expect(
      context.coordinator.getOwnership(
        ADMISSION.admissionId
      ).state
    ).toBe("UNRESOLVED");

    expect(context.completionOperation).toHaveBeenCalledTimes(1);
    expect(context.scheduler.stop).not.toHaveBeenCalled();
  });

  it("rejects completion without an attachment", async () => {
    const context = setup();

    await expect(
      context.completion.complete("missing-admission")
    ).rejects.toThrow(
      "Maintenance lifecycle attachment not found."
    );

    expect(context.completionOperation).not.toHaveBeenCalled();
  });

  it("does not repeat confirmed durable completion", async () => {
    const context = setup();

    context.attachment.settlement.closeRegistration();

    context.attachment.settlement.signalApplicationSettled(
      "SUCCEEDED"
    );

    await context.completion.complete(ADMISSION.admissionId);

    await expect(
      context.completion.complete(ADMISSION.admissionId)
    ).rejects.toThrow();

    expect(context.completionOperation).toHaveBeenCalledTimes(1);
  });
});

