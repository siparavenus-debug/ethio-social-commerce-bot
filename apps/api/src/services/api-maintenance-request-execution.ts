import type { Request } from "express";

import {
  getMaintenanceRequestContext
} from "./api-maintenance-request-binding.js";

import type {
  ApiMaintenanceLifecycleCompletion
} from "./api-maintenance-lifecycle-completion.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

export type MaintenanceFailureClassification =
  | "DEFINITIVE"
  | "UNRESOLVED";

export interface MaintenanceExecutionFailure {
  classification: MaintenanceFailureClassification;
  error: unknown;
}

export interface MaintenanceExecutionResult<T> {
  value: T;
  admissionId: string;
}

export class ApiMaintenanceRequestExecution {
  constructor(
    private readonly completion:
      ApiMaintenanceLifecycleCompletion,
    private readonly coordinator:
      ApiMaintenanceCoordinator
  ) {}

  async execute<T>(
    req: Request,
    workId: string,
    operation: () => Promise<T>,
    classifyFailure: (
      error: unknown
    ) => MaintenanceFailureClassification
  ): Promise<MaintenanceExecutionResult<T>> {
    const context =
      getMaintenanceRequestContext(req);

    this.coordinator.assertProtectedExecutionEligible(
      context.admissionId
    );

    let value!: T;
    let rejected = false;
    let failure: unknown;

    try {
      value = await context.work.track(
        workId,
        operation
      );
    } catch (error) {
      rejected = true;
      failure = error;
    }

    if (rejected) {
      let classification:
        MaintenanceFailureClassification =
          "UNRESOLVED";

      try {
        classification = classifyFailure(failure);
      } catch {
        classification = "UNRESOLVED";
      }

      if (
        classification !== "DEFINITIVE" &&
        classification !== "UNRESOLVED"
      ) {
        classification = "UNRESOLVED";
      }

      if (classification !== "DEFINITIVE") {
        this.coordinator.markUnresolved(
          context.admissionId
        );

        throw failure;
      }

      context.work.closeRegistration();

      context.work.signalApplicationSettled(
        "FAILED"
      );

      try {
        await this.completion.complete(
          context.admissionId
        );
      } catch (error) {
        try {
          this.coordinator.markUnresolved(
            context.admissionId
          );
        } catch {
          // Preserve the original completion failure.
        }

        throw error;
      }

      throw failure;
    }

    context.work.closeRegistration();

    context.work.signalApplicationSettled(
      "SUCCEEDED"
    );

    try {
      await this.completion.complete(
        context.admissionId
      );
    } catch (error) {
      try {
        this.coordinator.markUnresolved(
          context.admissionId
        );
      } catch {
        // Preserve the original completion failure.
      }

      throw error;
    }

    return {
      value,
      admissionId: context.admissionId
    };
  }
}
