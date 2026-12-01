import { describe, expect, it, vi } from "vitest";
import {
  readReconciliationSnapshot,
  validateReconciliationSnapshot,
  type ReconciliationClient,
} from "../src/services/api-maintenance-reconciliation-reader.js";

const observedAt = "2026-11-19T12:00:00.123456+00:00";
function validSnapshot() {
  return {
    controlCount: 1, singletonCount: 1, controlState: "NORMAL", controlGeneration: 3,
    observedAt, completedAdmissionCount: 2, nonCompletedAdmissionCount: 2,
    invalidAdmissionCount: 0, returnedAdmissionCount: 2,
    admissions: [
      { admissionId: "a", generation: 2, instanceId: "instance-a", requestCategory: "ORDER", status: "ACTIVE",
        admittedAt: "2026-11-19T10:00:00.123", lastHeartbeatAt: "2026-11-19T10:01:00.123",
        expiresAt: "2026-11-19T10:02:00.123", completedAt: null },
      { admissionId: "b", generation: 3, instanceId: "instance-b", requestCategory: "ORDER", status: "REVIEW_REQUIRED",
        admittedAt: "2026-11-19T10:00:00.123", lastHeartbeatAt: "2026-11-19T10:01:00.123",
        expiresAt: "2026-11-19T10:02:00.123", completedAt: null },
    ],
  };
}
function harness(snapshot: unknown = validSnapshot(), overrides: Partial<ReconciliationClient> = {}) {
  const statements: string[] = [];
  const client: ReconciliationClient = {
    connect: vi.fn(async () => {}),
    query: vi.fn(async sql => {
      statements.push(sql);
      if (sql === "SELECT session_user AS authenticated_role") {
        return { rows: [{ authenticated_role: "api_maintenance_reconciler_login" }] };
      }
      if (sql === "SELECT api_maintenance.read_reconciliation_snapshot() AS snapshot") {
        return { rows: [{ snapshot }] };
      }
      return { rows: [] };
    }),
    end: vi.fn(async () => {}),
    terminate: vi.fn(() => {}),
    ...overrides,
  };
  return { client, statements, factory: vi.fn(() => client) };
}

describe("M2-I3-B reconciliation snapshot validation", () => {
  it("preserves validated timestamp strings and unresolved expired ACTIVE evidence", () => {
    const raw = validSnapshot();
    expect(validateReconciliationSnapshot(raw, 3)).toBe(raw);
    expect(raw.admissions[0].admittedAt).toBe("2026-11-19T10:00:00.123");
  });
  it("rejects generation mismatch with typed failure", async () => {
    const h = harness();
    const result = await readReconciliationSnapshot({ expectedGeneration: 4 }, "test-connection", h.factory);
    expect(result).toEqual({ ok: false, error: { code: "GENERATION_MISMATCH", retryable: false } });
    expect(h.statements).not.toContain("COMMIT");
    expect(h.client.end).toHaveBeenCalledOnce();
  });
  it.each([
    ["extra snapshot key", (s: ReturnType<typeof validSnapshot>) => Object.assign(s, { unexpected: true })],
    ["wrong count", (s: ReturnType<typeof validSnapshot>) => { s.returnedAdmissionCount = 1; }],
    ["invalid count", (s: ReturnType<typeof validSnapshot>) => { s.invalidAdmissionCount = 1; }],
    ["invalid date", (s: ReturnType<typeof validSnapshot>) => { s.admissions[0].admittedAt = "2026-02-30T10:00:00"; }],
    ["timezone on admission", (s: ReturnType<typeof validSnapshot>) => { s.admissions[0].admittedAt += "Z"; }],
    ["missing observed offset", (s: ReturnType<typeof validSnapshot>) => { s.observedAt = "2026-11-19T12:00:00"; }],
    ["duplicate id", (s: ReturnType<typeof validSnapshot>) => { s.admissions[1].admissionId = "a"; }],
    ["out of order", (s: ReturnType<typeof validSnapshot>) => { s.admissions.reverse(); }],
    ["completed unresolved", (s: ReturnType<typeof validSnapshot>) => { s.admissions[0].status = "COMPLETED"; }],
    ["future admission generation", (s: ReturnType<typeof validSnapshot>) => { s.admissions[0].generation = 4; }],
    ["heartbeat before admission", (s: ReturnType<typeof validSnapshot>) => { s.admissions[0].lastHeartbeatAt = "2026-11-19T09:00:00"; }],
  ])("rejects %s", (_name, mutate) => {
    const raw = validSnapshot();
    mutate(raw);
    expect(() => validateReconciliationSnapshot(raw, 3)).toThrow();
  });
  it("rejects invalid request before creating a connection", async () => {
    const h = harness();
    expect(await readReconciliationSnapshot({ expectedGeneration: -1 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "INVALID_REQUEST", retryable: false } });
    expect(h.factory).not.toHaveBeenCalled();
  });
});

describe("M2-I3-B restricted database lifecycle", () => {
  it("uses the exact read-only transaction sequence and one snapshot call", async () => {
    const h = harness();
    const result = await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory);
    expect(result.ok).toBe(true);
    expect(h.statements).toEqual([
      "SELECT session_user AS authenticated_role",
      "BEGIN READ ONLY",
      "SET LOCAL statement_timeout = '30s'",
      "SET LOCAL lock_timeout = '5s'",
      "SET LOCAL ROLE api_maintenance_reconciler",
      "SELECT api_maintenance.read_reconciliation_snapshot() AS snapshot",
      "COMMIT",
    ]);
    expect(h.factory).toHaveBeenCalledOnce();
    expect(h.client.end).toHaveBeenCalledOnce();
  });
  it("rejects unauthorized login before beginning a transaction", async () => {
    const h = harness(undefined, {
      query: vi.fn(async sql => sql.includes("session_user")
        ? { rows: [{ authenticated_role: "api_maintenance_runtime_login" }] }
        : { rows: [] }),
    });
    expect(await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "UNAUTHORIZED_IDENTITY", retryable: false } });
    expect(h.client.query).toHaveBeenCalledTimes(1);
  });
  it("fails closed when COMMIT fails", async () => {
    const h = harness(undefined, {
      query: vi.fn(async sql => {
        if (sql === "COMMIT") throw new Error("sensitive database message");
        if (sql.includes("session_user")) return { rows: [{ authenticated_role: "api_maintenance_reconciler_login" }] };
        if (sql.includes("read_reconciliation_snapshot")) return { rows: [{ snapshot: validSnapshot() }] };
        return { rows: [] };
      }),
    });
    expect(await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "DATABASE_FAILURE", retryable: true } });
    expect(h.client.end).toHaveBeenCalledOnce();
  });
  it("fails closed when cleanup fails", async () => {
    const h = harness(undefined, { end: vi.fn(async () => { throw new Error("secret"); }) });
    expect(await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "CLEANUP_FAILED", retryable: false } });
  });
  it("never retries a failed connection", async () => {
    const h = harness(undefined, { connect: vi.fn(async () => { throw new Error("secret"); }) });
    expect(await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "CONNECTION_FAILED", retryable: true } });
    expect(h.factory).toHaveBeenCalledOnce();
  });
});


describe("M2-I3-B deadline and transport hardening", () => {
  it("terminates a stalled connection and does not retry", async () => {
    vi.useFakeTimers();
    try {
      const h = harness(undefined, { connect: vi.fn(() => new Promise<void>(() => {})) });
      const pending = readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await pending).toEqual({ ok: false, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
      expect(h.client.terminate).toHaveBeenCalled();
      expect(h.factory).toHaveBeenCalledOnce();
      expect(h.client.query).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("terminates a stalled snapshot query without committing", async () => {
    vi.useFakeTimers();
    try {
      const h = harness(undefined, {
        query: vi.fn(async sql => {
          if (sql.includes("session_user")) return { rows: [{ authenticated_role: "api_maintenance_reconciler_login" }] };
          if (sql.includes("read_reconciliation_snapshot")) return new Promise<{rows: Array<Record<string, unknown>>}>(() => {});
          return { rows: [] };
        }),
      });
      const pending = readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await pending).toEqual({ ok: false, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
      expect(h.client.terminate).toHaveBeenCalled();
      expect(h.client.query).not.toHaveBeenCalledWith("COMMIT");
    } finally { vi.useRealTimers(); }
  });
  it("terminates a stalled cleanup and never returns successful evidence", async () => {
    vi.useFakeTimers();
    try {
      const h = harness(undefined, { end: vi.fn(() => new Promise<void>(() => {})) });
      const pending = readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(await pending).toEqual({ ok: false, error: { code: "DEADLINE_EXCEEDED", retryable: true } });
      expect(h.client.terminate).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("terminates transport when cleanup rejects", async () => {
    const h = harness(undefined, { end: vi.fn(async () => { throw new Error("secret"); }) });
    expect(await readReconciliationSnapshot({ expectedGeneration: 3 }, "test-connection", h.factory))
      .toEqual({ ok: false, error: { code: "CLEANUP_FAILED", retryable: false } });
    expect(h.client.terminate).toHaveBeenCalledOnce();
  });
});
