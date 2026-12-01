import {
  ApiMaintenanceOperationGate
} from "./api-maintenance-operation-gate.js";
import { randomUUID } from "node:crypto";

import type {
  ApiMaintenanceShutdownControl
} from "./api-maintenance-shutdown-control.js";

import type {
  ApiMaintenanceApplicationSettlement
} from "./api-maintenance-application-settlement.js";

import type {
  MaintenanceCompletionOperation
} from "./api-maintenance-completion-adapter.js";

import type {
  ApiMaintenanceAdmission
} from "./api-maintenance-admission.js";

export type AdmissionOwnershipState =
  | "OWNED"
  | "PROCESSING"
  | "SETTLING"
  | "COMPLETED_CONFIRMED"
  | "UNRESOLVED";

export const INITIAL_ADMISSION_LEASE_SECONDS = 60;
export const NOMINAL_HEARTBEAT_INTERVAL_MS = 20_000;

export type MaintenanceHeartbeatOperation = (
  admissionId: string,
  admissionCapability: string,
  leaseSeconds: number
) => Promise<Date>;

interface OwnedAdmission {
  credentials: ApiMaintenanceAdmission;
  state: AdmissionOwnershipState;
  admittedAt: Date;
  leaseExpiresAt: Date;
  heartbeatInFlight: boolean;
}

export interface AdmissionOwnership {
  admissionId: string;
  admittedGeneration: number;
  state: AdmissionOwnershipState;
}

export class ApiMaintenanceCoordinator {
  readonly operationGate = new ApiMaintenanceOperationGate();
  readonly instanceId: string;

  private shutdownControl:
    ApiMaintenanceShutdownControl | undefined;

  private activeApplicationExecutionCount = 0;

  private shutdownUnresolvedReporter:
    | ((admissionId: string) => void)
    | undefined;

  private readonly admissions =
    new Map<string, OwnedAdmission>();

  constructor(
    instanceId: string = randomUUID()
  ) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        instanceId
      )
    ) {
      throw new Error(
        "Invalid maintenance coordinator instance identity."
      );
    }

    this.instanceId = instanceId;
  }

  bindShutdownControl(
    control: ApiMaintenanceShutdownControl
  ): void {
    if (this.shutdownControl !== undefined) {
      throw new Error(
        "Maintenance shutdown control is already bound."
      );
    }

    this.shutdownControl = control;
  }

  bindShutdownUnresolvedReporter(
    reporter: (admissionId: string) => void
  ): void {
    if (this.shutdownUnresolvedReporter !== undefined) {
      throw new Error(
        "Maintenance shutdown unresolved reporter is already bound."
      );
    }

    this.shutdownUnresolvedReporter = reporter;
  }

  private transitionToUnresolved(
    admission: OwnedAdmission
  ): void {
    const wasUnresolved =
      admission.state === "UNRESOLVED";

    admission.state = "UNRESOLVED";

    if (
      !wasUnresolved &&
      this.shutdownControl?.isShuttingDown() === true
    ) {
      try {
        this.shutdownUnresolvedReporter?.(
          admission.credentials.admissionId
        );
      } catch {
        // Diagnostic failure must not interrupt ownership fencing.
      }
    }
  }

  private assertShutdownProcessingOpen(
    admission: OwnedAdmission
  ): void {
    if (
      this.shutdownControl !== undefined &&
      !this.shutdownControl.isProcessingOpen()
    ) {
      if (admission.state !== "COMPLETED_CONFIRMED") {
        this.transitionToUnresolved(admission);
      }

      throw new Error(
        "Maintenance shutdown processing is closed."
      );
    }
  }

  registerAdmission(
    admission: ApiMaintenanceAdmission
  ): AdmissionOwnership {
    if (
      !admission.admissionId?.trim() ||
      !Number.isInteger(admission.admittedGeneration) ||
      !/^[0-9a-f]{64}$/.test(
        admission.admissionCapability
      )
    ) {
      throw new Error(
        "Invalid maintenance admission ownership credentials."
      );
    }

    if (
      this.admissions.has(admission.admissionId)
    ) {
      throw new Error(
        "Maintenance admission ownership already exists."
      );
    }

    const admittedAt = new Date();

    this.admissions.set(
      admission.admissionId,
      {
        credentials: { ...admission },
        state: "OWNED",
        admittedAt,
        leaseExpiresAt: new Date(
          admittedAt.getTime() +
            INITIAL_ADMISSION_LEASE_SECONDS * 1000
        ),
        heartbeatInFlight: false
      }
    );

    return this.getOwnership(
      admission.admissionId
    );
  }

  getOwnership(
    admissionId: string
  ): AdmissionOwnership {
    const admission =
      this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    return {
      admissionId,
      admittedGeneration:
        admission.credentials.admittedGeneration,
      state: admission.state
    };
  }

  markProcessing(
    admissionId: string
  ): AdmissionOwnership {
    const admission =
      this.admissions.get(admissionId);

    if (
      !admission ||
      admission.state !== "OWNED" ||
      admission.heartbeatInFlight
    ) {
      throw new Error(
        "Maintenance admission cannot enter processing."
      );
    }

    if (
      Date.now() >=
      admission.leaseExpiresAt.getTime()
    ) {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance admission lease is no longer safe."
      );
    }

    this.assertShutdownProcessingOpen(admission);

    admission.state = "PROCESSING";

    return this.getOwnership(admissionId);
  }

  async heartbeatAdmission(
    admissionId: string,
    operation: MaintenanceHeartbeatOperation
  ): Promise<Date> {
    const admission =
      this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    if (
      admission.state !== "OWNED" &&
      admission.state !== "PROCESSING"
    ) {
      throw new Error(
        "Maintenance admission is not eligible for heartbeat."
      );
    }

    if (admission.heartbeatInFlight) {
      throw new Error(
        "Maintenance heartbeat is already in progress."
      );
    }

    if (
      Date.now() >=
      admission.leaseExpiresAt.getTime()
    ) {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance admission lease is no longer safe."
      );
    }

    this.assertShutdownProcessingOpen(admission);

    const releaseOperation =
      this.operationGate.beginHeartbeat(admissionId);

    admission.heartbeatInFlight = true;

    try {
      const expiresAt = await operation(
        admission.credentials.admissionId,
        admission.credentials.admissionCapability,
        INITIAL_ADMISSION_LEASE_SECONDS
      );

      this.assertShutdownProcessingOpen(admission);

      if (
        !(expiresAt instanceof Date) ||
        Number.isNaN(expiresAt.getTime()) ||
        expiresAt.getTime() <= Date.now() ||
        this.getOwnership(admissionId).state === "UNRESOLVED" ||
        Date.now() >=
          admission.leaseExpiresAt.getTime()
      ) {
        throw new Error(
          "Maintenance heartbeat did not confirm a safe lease."
        );
      }

      admission.leaseExpiresAt =
        new Date(expiresAt.getTime());

      return new Date(expiresAt.getTime());
    } catch {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance heartbeat outcome is unresolved."
      );
    } finally {
      admission.heartbeatInFlight = false;
      releaseOperation();
    }
  }

  async completeAdmission(
    admissionId: string,
    settlement: ApiMaintenanceApplicationSettlement,
    operation: MaintenanceCompletionOperation
  ): Promise<AdmissionOwnership> {
    const admission = this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    const snapshot = settlement.snapshot();

    if (
      settlement.admissionId !== admissionId ||
      snapshot.admissionId !== admissionId
    ) {
      throw new Error(
        "Application settlement admission identity mismatch."
      );
    }

    if (
      !settlement.isApplicationSettled() ||
      !snapshot.registrationClosed ||
      (snapshot.outcome !== "SUCCEEDED" &&
        snapshot.outcome !== "FAILED") ||
      snapshot.pendingWorkCount !== 0 ||
      snapshot.transferredWorkCount !== 0 ||
      (
        snapshot.outcome === "SUCCEEDED" &&
        snapshot.unresolvedFailureCount !== 0
      )
    ) {
      throw new Error(
        "Application settlement is not confirmed."
      );
    }

    if (
      admission.state !== "OWNED" &&
      admission.state !== "PROCESSING"
    ) {
      throw new Error(
        "Maintenance admission is not eligible for completion."
      );
    }

    if (Date.now() >= admission.leaseExpiresAt.getTime()) {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance admission lease is no longer safe."
      );
    }

    this.assertShutdownProcessingOpen(admission);

    const releaseOperation =
      this.operationGate.beginCompletion(admissionId);

    admission.state = "SETTLING";

    try {
      await operation(
        admission.credentials.admissionId,
        admission.credentials.admissionCapability
      );

      this.assertShutdownProcessingOpen(admission);

      if (
        this.getOwnership(admissionId).state !== "SETTLING" ||
        Date.now() >= admission.leaseExpiresAt.getTime()
      ) {
        throw new Error(
          "Maintenance completion ownership or lease is no longer safe."
        );
      }

      admission.state = "COMPLETED_CONFIRMED";

      return this.getOwnership(admissionId);
    } catch {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance durable completion outcome is unresolved."
      );
    } finally {
      releaseOperation();
    }
  }
  getLeaseExpiry(
    admissionId: string
  ): Date {
    const admission =
      this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    return new Date(
      admission.leaseExpiresAt.getTime()
    );
  }

  isHeartbeatInFlight(
    admissionId: string
  ): boolean {
    const admission =
      this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    return admission.heartbeatInFlight;
  }

  markUnresolved(
    admissionId: string
  ): AdmissionOwnership {
    const admission =
      this.admissions.get(admissionId);

    if (
      !admission ||
      admission.state === "COMPLETED_CONFIRMED"
    ) {
      throw new Error(
        "Maintenance admission cannot become unresolved."
      );
    }

    this.transitionToUnresolved(admission);

    return this.getOwnership(admissionId);
  }

  assertProtectedExecutionEligible(admissionId: string): void {
    const admission = this.admissions.get(admissionId);

    if (!admission) {
      throw new Error(
        "Maintenance admission ownership not found."
      );
    }

    if (
      admission.state !== "OWNED" &&
      admission.state !== "PROCESSING"
    ) {
      throw new Error(
        "Maintenance admission is not eligible for protected execution."
      );
    }

    this.assertShutdownProcessingOpen(admission);

    if (admission.leaseExpiresAt.getTime() <= Date.now()) {
      this.transitionToUnresolved(admission);

      throw new Error(
        "Maintenance admission lease expired."
      );
    }
  }
  fenceUnfinishedAdmissions(): readonly AdmissionOwnership[] {
    if (
      this.shutdownControl === undefined ||
      !this.shutdownControl.isShuttingDown() ||
      this.shutdownControl.isProcessingOpen()
    ) {
      throw new Error(
        "Maintenance shutdown processing must be closed before fencing."
      );
    }

    const fenced: AdmissionOwnership[] = [];

    for (const [admissionId, admission] of this.admissions) {
      if (
        admission.state === "OWNED" ||
        admission.state === "PROCESSING" ||
        admission.state === "SETTLING"
      ) {
        this.transitionToUnresolved(admission);

        fenced.push(
          this.getOwnership(admissionId)
        );
      }
    }

    return fenced;
  }

  getUnresolvedAdmissionCount(): number {
    let count = 0;

    for (const admission of this.admissions.values()) {
      if (admission.state === "UNRESOLVED") {
        count++;
      }
    }

    return count;
  }

  beginApplicationExecution(
    admissionId: string
  ): () => void {
    this.assertProtectedExecutionEligible(admissionId);

    this.activeApplicationExecutionCount += 1;

    let released = false;

    return (): void => {
      if (released) {
        return;
      }

      released = true;
      this.activeApplicationExecutionCount -= 1;
    };
  }

  getActiveApplicationExecutionCount(): number {
    return this.activeApplicationExecutionCount;
  }

  getActiveMaintenanceOperationCount(): number {
    return this.operationGate.getActiveOperationCount();
  }

  getActiveAdmissionCount(): number {
    let count = 0;

    for (
      const admission of this.admissions.values()
    ) {
      if (
        admission.state !== "COMPLETED_CONFIRMED" &&
        admission.state !== "UNRESOLVED"
      ) {
        count++;
      }
    }

    return count;
  }
}




