export type ApplicationSettlementOutcome =
  | "SUCCEEDED"
  | "FAILED";

export type ApplicationWorkState =
  | "PENDING"
  | "SETTLED"
  | "TRANSFERRED";

interface ApplicationWork {
  state: ApplicationWorkState;
  transferReference?: string;
  failureState: "NONE" | "UNRESOLVED" | "RESOLVED";
}

export interface ApplicationSettlementSnapshot {
  admissionId: string;
  outcome: ApplicationSettlementOutcome | null;
  registrationClosed: boolean;
  unresolvedFailureCount: number;
  pendingWorkCount: number;
  settledWorkCount: number;
  transferredWorkCount: number;
}

export class ApiMaintenanceApplicationSettlement {
  private readonly work = new Map<string, ApplicationWork>();

  private outcome: ApplicationSettlementOutcome | null = null;

  private registrationClosed = false;

  constructor(readonly admissionId: string) {
    if (!admissionId.trim()) {
      throw new Error(
        "Application settlement requires an admission identity."
      );
    }
  }

  registerWork(workId: string): void {
    if (this.outcome !== null) {
      throw new Error(
        "Application settlement is already finalized."
      );
    }

    if (this.registrationClosed) {
      throw new Error(
        "Application work registration is closed."
      );
    }

    if (!workId.trim()) {
      throw new Error("Invalid application work identity.");
    }

    if (this.work.has(workId)) {
      throw new Error(
        "Application work identity already exists."
      );
    }

    this.work.set(workId, {
      state: "PENDING",
      failureState: "NONE"
    });
  }

  settleWork(workId: string): void {
    const work = this.work.get(workId);

    if (!work || work.state !== "PENDING") {
      throw new Error(
        "Application work is not eligible for settlement."
      );
    }

    work.state = "SETTLED";
  }

  recordWorkFailure(workId: string): void {
    if (this.outcome !== null) {
      throw new Error(
        "Application settlement is already finalized."
      );
    }

    const work = this.work.get(workId);

    if (!work || work.state !== "PENDING" ||
        work.failureState !== "NONE") {
      throw new Error(
        "Application work failure is not eligible for recording."
      );
    }

    work.failureState = "UNRESOLVED";
  }

  resolveWorkFailure(workId: string): void {
    if (this.outcome !== null) {
      throw new Error(
        "Application settlement is already finalized."
      );
    }

    const work = this.work.get(workId);

    if (!work || work.state !== "SETTLED" ||
        work.failureState !== "UNRESOLVED") {
      throw new Error(
        "Application work failure is not eligible for resolution."
      );
    }

    work.failureState = "RESOLVED";
  }

  transferWork(
    workId: string,
    transferReference: string
  ): never {
    void workId;
    void transferReference;

    throw new Error(
      "Application work transfer requires verified receiving-lifecycle acknowledgement."
    );
  }
  closeRegistration(): ApplicationSettlementSnapshot {
    if (this.outcome !== null) {
      throw new Error(
        "Application settlement is already finalized."
      );
    }

    if (this.registrationClosed) {
      throw new Error(
        "Application work registration is already closed."
      );
    }

    this.registrationClosed = true;

    return this.snapshot();
  }

  signalApplicationSettled(
    outcome: ApplicationSettlementOutcome
  ): ApplicationSettlementSnapshot {
    if (this.outcome !== null) {
      throw new Error(
        "Application settlement is already finalized."
      );
    }

    if (outcome !== "SUCCEEDED" && outcome !== "FAILED") {
      throw new Error(
        "Invalid application settlement outcome."
      );
    }

    if (!this.registrationClosed) {
      throw new Error(
        "Application work registration remains open."
      );
    }

    if (this.getPendingWorkCount() !== 0) {
      throw new Error(
        "Application work remains outstanding."
      );
    }

    if (
      outcome === "SUCCEEDED" &&
      this.getUnresolvedFailureCount() !== 0
    ) {
      throw new Error(
        "Unresolved application work failures prevent success."
      );
    }

    this.outcome = outcome;

    return this.snapshot();
  }

  getPendingWorkCount(): number {
    let count = 0;

    for (const work of this.work.values()) {
      if (work.state === "PENDING") {
        count++;
      }
    }

    return count;
  }

  getUnresolvedFailureCount(): number {
    let count = 0;

    for (const work of this.work.values()) {
      if (work.failureState === "UNRESOLVED") {
        count++;
      }
    }

    return count;
  }

  isApplicationSettled(): boolean {
    return this.outcome !== null;
  }

  snapshot(): ApplicationSettlementSnapshot {
    let pendingWorkCount = 0;
    let settledWorkCount = 0;
    let transferredWorkCount = 0;

    for (const work of this.work.values()) {
      if (work.state === "PENDING") {
        pendingWorkCount++;
      } else if (work.state === "SETTLED") {
        settledWorkCount++;
      } else {
        transferredWorkCount++;
      }
    }

    return {
      admissionId: this.admissionId,
      outcome: this.outcome,
      registrationClosed: this.registrationClosed,
      unresolvedFailureCount: this.getUnresolvedFailureCount(),
      pendingWorkCount,
      settledWorkCount,
      transferredWorkCount
    };
  }
}


