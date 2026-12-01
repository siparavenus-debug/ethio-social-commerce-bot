import { describe, expect, it } from "vitest";

import {
  ApiMaintenanceOperationGate
} from "../src/services/api-maintenance-operation-gate.js";

describe("ApiMaintenanceOperationGate — I4-B1", () => {
  const admissionId = "operation-test-admission";

  it("rejects an empty admission identity", () => {
    const gate = new ApiMaintenanceOperationGate();

    expect(() => gate.beginHeartbeat(" ")).toThrow(
      "Maintenance operation requires an admission identity."
    );

    expect(() => gate.beginCompletion(" ")).toThrow(
      "Maintenance operation requires an admission identity."
    );
  });

  it("acquires and releases heartbeat ownership", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginHeartbeat(admissionId);

    expect(gate.hasActiveOperation(admissionId)).toBe(true);
    expect(gate.isCompletionReserved(admissionId)).toBe(false);

    release();

    expect(gate.hasActiveOperation(admissionId)).toBe(false);
  });

  it("rejects overlapping heartbeats", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginHeartbeat(admissionId);

    expect(() => gate.beginHeartbeat(admissionId)).toThrow(
      "Maintenance admission has an active operation."
    );

    release();
  });

  it("rejects completion during an active heartbeat", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginHeartbeat(admissionId);

    expect(() => gate.beginCompletion(admissionId)).toThrow(
      "Maintenance admission has an active operation."
    );

    expect(gate.isCompletionReserved(admissionId)).toBe(false);

    release();
  });

  it("permanently reserves completion once acquired", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginCompletion(admissionId);

    expect(gate.hasActiveOperation(admissionId)).toBe(true);
    expect(gate.isCompletionReserved(admissionId)).toBe(true);

    release();

    expect(gate.hasActiveOperation(admissionId)).toBe(false);
    expect(gate.isCompletionReserved(admissionId)).toBe(true);

    expect(() => gate.beginHeartbeat(admissionId)).toThrow(
      "Maintenance admission is reserved for completion."
    );

    expect(() => gate.beginCompletion(admissionId)).toThrow(
      "Maintenance completion is already reserved."
    );
  });

  it("rejects double release", () => {
    const gate = new ApiMaintenanceOperationGate();

    const release = gate.beginHeartbeat(admissionId);

    release();

    expect(() => release()).toThrow(
      "Maintenance operation was already released."
    );
  });

  it("keeps admissions independent", () => {
    const gate = new ApiMaintenanceOperationGate();

    const releaseA = gate.beginHeartbeat("admission-a");
    const releaseB = gate.beginCompletion("admission-b");

    expect(gate.hasActiveOperation("admission-a")).toBe(true);
    expect(gate.hasActiveOperation("admission-b")).toBe(true);

    expect(gate.isCompletionReserved("admission-a")).toBe(false);
    expect(gate.isCompletionReserved("admission-b")).toBe(true);

    releaseA();
    releaseB();

    expect(gate.hasActiveOperation("admission-a")).toBe(false);
    expect(gate.hasActiveOperation("admission-b")).toBe(false);
  });

  it("allows a later heartbeat after confirmed release", () => {
    const gate = new ApiMaintenanceOperationGate();

    const releaseFirst = gate.beginHeartbeat(admissionId);

    releaseFirst();

    const releaseSecond = gate.beginHeartbeat(admissionId);

    expect(gate.hasActiveOperation(admissionId)).toBe(true);

    releaseSecond();
  });
});
