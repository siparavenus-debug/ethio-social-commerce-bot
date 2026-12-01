import type { Request } from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

import type {
  ApiMaintenanceLifecycleCompletion
} from "./api-maintenance-lifecycle-completion.js";

export type MaintenanceMiddlewareOutcome =
  | { kind: "CONTINUE" }
  | {
      kind: "DEFINITIVE_REJECTION";
      status: number;
      body: { error: string };
    }
  | { kind: "UNRESOLVED" };

export class ApiMaintenanceMiddlewareExecution {
  constructor(
    private readonly coordinator:
      ApiMaintenanceCoordinator,
    private readonly completion:
      ApiMaintenanceLifecycleCompletion
  ) {}

  async execute(
    request: Request,
    workId: string,
    operation: () => Promise<MaintenanceMiddlewareOutcome>
  ): Promise<MaintenanceMiddlewareOutcome> {
    const context =
      getMaintenanceRequestContext(request);

    this.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );

    let outcome: MaintenanceMiddlewareOutcome;

    try {
      outcome = await context.work.track(
        workId,
        operation
      );
    } catch (error) {
      this.coordinator.markUnresolved(
        context.admissionId
      );

      throw error;
    }

    if (outcome.kind === "CONTINUE") {
      return outcome;
    }

    if (outcome.kind === "UNRESOLVED") {
      this.coordinator.markUnresolved(
        context.admissionId
      );

      return outcome;
    }

    if (outcome.kind !== "DEFINITIVE_REJECTION") {
      this.coordinator.markUnresolved(
        context.admissionId
      );

      throw new Error(
        "Unknown maintenance middleware outcome."
      );
    }

    try {
      context.work.closeRegistration();

      context.work.signalApplicationSettled(
        "FAILED"
      );

      await this.completion.complete(
        context.admissionId
      );

      return outcome;
    } catch (error) {
      this.coordinator.markUnresolved(
        context.admissionId
      );

      throw error;
    }
  }
}

