import {
  describe,
  expect,
  it
} from "vitest";

import {
  ApiMaintenanceCoordinator
} from "../src/services/api-maintenance-coordinator.js";

import {
  ApiMaintenanceApplicationSettlement
} from "../src/services/api-maintenance-application-settlement.js";

import {
  createMaintenanceRequestContext
} from "../src/services/api-maintenance-request-context.js";

const INSTANCE_ID =
  "123e4567-e89b-42d3-a456-426614174000";

const ADMISSION = {
  admissionId: "request-context-1",
  admittedGeneration: 1,
  admissionCapability: "a".repeat(64)
};

function setup() {
  const coordinator =
    new ApiMaintenanceCoordinator(INSTANCE_ID);

  coordinator.registerAdmission({ ...ADMISSION });
  coordinator.markProcessing(ADMISSION.admissionId);

  const settlement =
    new ApiMaintenanceApplicationSettlement(
      ADMISSION.admissionId
    );

  return {
    coordinator,
    settlement,
    attachment: {
      admissionId: ADMISSION.admissionId,
      settlement
    }
  };
}

describe("maintenance request lifecycle context", () => {
  it("creates a context for eligible admission ownership", () => {
    const context = setup();

    const requestContext = createMaintenanceRequestContext(
      context.coordinator,
      context.attachment
    );

    expect(requestContext.admissionId)
      .toBe(ADMISSION.admissionId);

    expect(requestContext.work.snapshot().admissionId)
      .toBe(ADMISSION.admissionId);
  });

  it("does not expose the admission capability", () => {
    const context = setup();

    const requestContext = createMaintenanceRequestContext(
      context.coordinator,
      context.attachment
    );

    expect(
      Object.keys(requestContext)
    ).toEqual(["admissionId", "work"]);

    expect(
      JSON.stringify(requestContext)
    ).not.toContain(ADMISSION.admissionCapability);
  });

  it("rejects mismatched settlement identity", () => {
    const context = setup();

    expect(() => {
      createMaintenanceRequestContext(
        context.coordinator,
        {
          admissionId: ADMISSION.admissionId,
          settlement:
            new ApiMaintenanceApplicationSettlement(
              "different-admission"
            )
        }
      );
    }).toThrow(
      "Maintenance request context settlement identity mismatch."
    );
  });

  it("rejects unresolved admission ownership", () => {
    const context = setup();

    context.coordinator.markUnresolved(
      ADMISSION.admissionId
    );

    expect(() => {
      createMaintenanceRequestContext(
        context.coordinator,
        context.attachment
      );
    }).toThrow();
  });

  it("keeps application settlement explicit", () => {
    const context = setup();

    const requestContext = createMaintenanceRequestContext(
      context.coordinator,
      context.attachment
    );

    requestContext.work.register("async-work");

    expect(context.settlement.isApplicationSettled())
      .toBe(false);

    expect(requestContext.work.snapshot().pendingWorkCount)
      .toBe(1);
  });

  it("rejects new work after ownership becomes unresolved", () => {
    const context = setup();

    const requestContext = createMaintenanceRequestContext(
      context.coordinator,
      context.attachment
    );

    context.coordinator.markUnresolved(
      ADMISSION.admissionId
    );

    expect(() => {
      requestContext.work.register("late-work");
    }).toThrow();
  });
});
