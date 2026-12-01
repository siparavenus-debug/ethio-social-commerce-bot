import type {
  ApplicationSettlementOutcome,
  ApplicationSettlementSnapshot,
  ApiMaintenanceApplicationSettlement
} from "./api-maintenance-application-settlement.js";

import type {
  ApiMaintenanceCoordinator
} from "./api-maintenance-coordinator.js";

export class ApiMaintenanceRequestWork {
  constructor(
    private readonly coordinator: ApiMaintenanceCoordinator,
    private readonly settlement: ApiMaintenanceApplicationSettlement
  ) {}

  register(workId: string): void {
    this.coordinator.assertProtectedExecutionEligible(
      this.settlement.admissionId
    );

    this.settlement.registerWork(workId);
  }

  settle(workId: string): void {
    this.settlement.settleWork(workId);
  }

  async track<T>(
    workId: string,
    operation: () => Promise<T>
  ): Promise<T> {
    const releaseExecution =
      this.coordinator.beginApplicationExecution(
        this.settlement.admissionId
      );

    try {
      this.register(workId);

      try {
        return await operation();
      } catch (error) {
        this.settlement.recordWorkFailure(workId);
        throw error;
      } finally {
        this.settle(workId);
      }
    } finally {
      releaseExecution();
    }
  }

  resolveFailure(workId: string): void {
    this.coordinator.assertProtectedExecutionEligible(
      this.settlement.admissionId
    );

    this.settlement.resolveWorkFailure(workId);
  }

  closeRegistration(): ApplicationSettlementSnapshot {
    this.coordinator.assertProtectedExecutionEligible(
      this.settlement.admissionId
    );

    return this.settlement.closeRegistration();
  }

  signalApplicationSettled(
    outcome: ApplicationSettlementOutcome
  ): ApplicationSettlementSnapshot {
    this.coordinator.assertProtectedExecutionEligible(
      this.settlement.admissionId
    );

    return this.settlement.signalApplicationSettled(outcome);
  }

  snapshot(): ApplicationSettlementSnapshot {
    return this.settlement.snapshot();
  }
}

