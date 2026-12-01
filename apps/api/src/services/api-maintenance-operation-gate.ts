export type MaintenanceOperationKind =
  | "HEARTBEAT"
  | "COMPLETION";

interface OperationOwnership {
  kind: MaintenanceOperationKind;
  token: symbol;
}

export class ApiMaintenanceOperationGate {
  private readonly active = new Map<
    string,
    OperationOwnership
  >();

  private readonly completionReserved = new Set<string>();

  beginHeartbeat(admissionId: string): () => void {
    if (!admissionId.trim()) {
      throw new Error(
        "Maintenance operation requires an admission identity."
      );
    }

    if (this.completionReserved.has(admissionId)) {
      throw new Error(
        "Maintenance admission is reserved for completion."
      );
    }

    return this.acquire(admissionId, "HEARTBEAT");
  }

  beginCompletion(admissionId: string): () => void {
    if (!admissionId.trim()) {
      throw new Error(
        "Maintenance operation requires an admission identity."
      );
    }

    if (this.completionReserved.has(admissionId)) {
      throw new Error(
        "Maintenance completion is already reserved."
      );
    }

    if (this.active.has(admissionId)) {
      throw new Error(
        "Maintenance admission has an active operation."
      );
    }

    this.completionReserved.add(admissionId);

    return this.acquire(admissionId, "COMPLETION");
  }

  getActiveOperationCount(): number {
    return this.active.size;
  }

  hasActiveOperation(admissionId: string): boolean {
    return this.active.has(admissionId);
  }

  isCompletionReserved(admissionId: string): boolean {
    return this.completionReserved.has(admissionId);
  }

  private acquire(
    admissionId: string,
    kind: MaintenanceOperationKind
  ): () => void {
    if (this.active.has(admissionId)) {
      throw new Error(
        "Maintenance admission has an active operation."
      );
    }

    const token = Symbol(kind);

    this.active.set(admissionId, {
      kind,
      token
    });

    let released = false;

    return () => {
      if (released) {
        throw new Error(
          "Maintenance operation was already released."
        );
      }

      const current = this.active.get(admissionId);

      if (!current || current.token !== token) {
        throw new Error(
          "Maintenance operation ownership mismatch."
        );
      }

      released = true;
      this.active.delete(admissionId);
    };
  }
}
