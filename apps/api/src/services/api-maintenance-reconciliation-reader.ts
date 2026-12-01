import { Client } from "pg";

const DEADLINE_MS = 45_000;
const MAX_ADMISSIONS = 10_000;
const EXPECTED_ROLE = "api_maintenance_reconciler_login";
const REQUIRED_KEYS = ["controlCount", "singletonCount", "controlState", "controlGeneration", "observedAt", "completedAdmissionCount", "nonCompletedAdmissionCount", "invalidAdmissionCount", "returnedAdmissionCount", "admissions"] as const;
const ADMISSION_KEYS = ["admissionId", "generation", "instanceId", "requestCategory", "status", "admittedAt", "lastHeartbeatAt", "expiresAt", "completedAt"] as const;

export interface ReconciliationReadRequest { expectedGeneration: number }
export interface ValidatedAdmission {
  admissionId: string;
  generation: number;
  instanceId: string;
  requestCategory: string;
  status: "ACTIVE" | "REVIEW_REQUIRED";
  admittedAt: string;
  lastHeartbeatAt: string;
  expiresAt: string;
  completedAt: null;
}
export interface ValidatedReconciliationSnapshot {
  controlCount: 1;
  singletonCount: 1;
  controlState: "NORMAL" | "DRAINING" | "QUIESCENT";
  controlGeneration: number;
  observedAt: string;
  completedAdmissionCount: number;
  nonCompletedAdmissionCount: number;
  invalidAdmissionCount: 0;
  returnedAdmissionCount: number;
  admissions: ValidatedAdmission[];
}
export type ReconciliationReadErrorCode =
  | "INVALID_REQUEST" | "NOT_CONFIGURED" | "CONNECTION_FAILED"
  | "UNAUTHORIZED_IDENTITY" | "DATABASE_FAILURE" | "SNAPSHOT_INVALID"
  | "GENERATION_MISMATCH" | "DEADLINE_EXCEEDED" | "CLEANUP_FAILED";
export type ReconciliationReadResult =
  | { ok: true; snapshot: ValidatedReconciliationSnapshot }
  | { ok: false; error: { code: ReconciliationReadErrorCode; retryable: boolean } };

class ReaderFailure extends Error {
  constructor(readonly code: ReconciliationReadErrorCode) { super(code); }
}
function assertValid(value: unknown, condition: boolean): asserts value {
  if (!condition) throw new ReaderFailure("SNAPSHOT_INVALID");
}
function record(value: unknown): Record<string, unknown> {
  assertValid(value, typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  assertValid(value, Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
const NAIVE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/;
const AWARE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;
function timestamp(value: unknown, aware: boolean): value is string {
  if (typeof value !== "string") return false;
  const match = (aware ? AWARE : NAIVE).exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  if (y < 1 || m < 1 || m > 12 || d < 1 || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (d > days[m - 1]!) return false;
  if (aware) {
    const offset = match[8];
    if (offset !== "Z" && (!offset || Number(offset.slice(1, 3)) > 14 || Number(offset.slice(4, 6)) > 59)) return false;
  }
  return true;
}
function naiveOrder(value: string): string {
  // Same calendar convention, no timezone conversion; padding preserves microsecond ordering.
  const normalized = value.replace(" ", "T");
  const [base, fraction = ""] = normalized.split(".");
  return `${base}.${fraction.padEnd(6, "0")}`;
}
export function validateReconciliationSnapshot(raw: unknown, expectedGeneration: number): ValidatedReconciliationSnapshot {
  const s = record(raw);
  exactKeys(s, REQUIRED_KEYS);
  assertValid(s.controlCount, s.controlCount === 1);
  assertValid(s.singletonCount, s.singletonCount === 1);
  assertValid(s.controlState, s.controlState === "NORMAL" || s.controlState === "DRAINING" || s.controlState === "QUIESCENT");
  assertValid(s.controlGeneration, nonnegativeInteger(s.controlGeneration));
  assertValid(s.observedAt, timestamp(s.observedAt, true));
  for (const key of ["completedAdmissionCount", "nonCompletedAdmissionCount", "invalidAdmissionCount", "returnedAdmissionCount"] as const) {
    assertValid(s[key], nonnegativeInteger(s[key]));
  }
  assertValid(s.invalidAdmissionCount, s.invalidAdmissionCount === 0);
  assertValid(s.nonCompletedAdmissionCount, (s.nonCompletedAdmissionCount as number) <= MAX_ADMISSIONS);
  assertValid(s.admissions, Array.isArray(s.admissions));
  const admissions = s.admissions as unknown[];
  assertValid(admissions, admissions.length === s.nonCompletedAdmissionCount && admissions.length === s.returnedAdmissionCount);
  const seen = new Set<string>();
  let previous: { at: string; id: string } | undefined;
  for (const item of admissions) {
    const a = record(item);
    exactKeys(a, ADMISSION_KEYS);
    assertValid(a.admissionId, nonblank(a.admissionId) && !seen.has(a.admissionId));
    seen.add(a.admissionId as string);
    assertValid(a.generation, nonnegativeInteger(a.generation) && a.generation <= (s.controlGeneration as number));
    assertValid(a.instanceId, nonblank(a.instanceId));
    assertValid(a.requestCategory, nonblank(a.requestCategory));
    assertValid(a.status, a.status === "ACTIVE" || a.status === "REVIEW_REQUIRED");
    for (const key of ["admittedAt", "lastHeartbeatAt", "expiresAt"] as const) {
      assertValid(a[key], timestamp(a[key], false));
    }
    assertValid(a.completedAt, a.completedAt === null);
    const admitted = naiveOrder(a.admittedAt as string);
    assertValid(a.lastHeartbeatAt, naiveOrder(a.lastHeartbeatAt as string) >= admitted);
    assertValid(a.expiresAt, naiveOrder(a.expiresAt as string) > admitted);
    if (previous) assertValid(a.admissionId, admitted > previous.at || (admitted === previous.at && (a.admissionId as string) > previous.id));
    previous = { at: admitted, id: a.admissionId as string };
  }
  if (s.controlGeneration !== expectedGeneration) throw new ReaderFailure("GENERATION_MISMATCH");
  return s as unknown as ValidatedReconciliationSnapshot;
}

export interface ReconciliationClient {
  connect(): Promise<void>;
  query(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
  /** Force-close the transport on deadline; must be synchronous and idempotent. */
  terminate(): void;
}
export type ReconciliationClientFactory = (connectionString: string) => ReconciliationClient;
const defaultFactory: ReconciliationClientFactory = connectionString => {
  const client = new Client({
    connectionString,
    application_name: "api-maintenance-reconciliation-reader",
    connectionTimeoutMillis: 10_000,
    query_timeout: 35_000
  });
  return {
    connect: () => client.connect(),
    query: sql => client.query(sql),
    end: () => client.end(),
    terminate: () => {
      // pg exposes its active socket through connection.stream. This is a
      // force-close, not an SQL CANCEL or a guarantee of server rollback timing.
      const stream = client.connection?.stream;
      if (stream && typeof stream.destroy === "function") stream.destroy();
    }
  };
};

export async function readReconciliationSnapshot(
  request: ReconciliationReadRequest,
  connectionString: string,
  createClient: ReconciliationClientFactory = defaultFactory
): Promise<ReconciliationReadResult> {
  if (!request || !nonnegativeInteger(request.expectedGeneration)) {
    return { ok: false, error: { code: "INVALID_REQUEST", retryable: false } };
  }
  if (typeof connectionString !== "string" || !connectionString.trim()) {
    return { ok: false, error: { code: "NOT_CONFIGURED", retryable: false } };
  }

  let client: ReconciliationClient | undefined;
  let expired = false;
  let code: ReconciliationReadErrorCode | undefined;
  let snapshot: ValidatedReconciliationSnapshot | undefined;
  let phase: "connect" | "query" = "connect";
  const deadline = performance.now() + DEADLINE_MS;
  let rejectDeadline!: (reason: ReaderFailure) => void;
  const deadlineFailure = new ReaderFailure("DEADLINE_EXCEEDED");
  const deadlinePromise = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  // Attach a rejection observer even if the client factory throws synchronously.
  void deadlinePromise.catch(() => undefined);
  const terminate = () => {
    try { client?.terminate(); } catch { /* fail closed; transport state uncertain */ }
  };
  const timer = setTimeout(() => {
    expired = true;
    terminate();
    rejectDeadline(deadlineFailure);
  }, Math.max(0, deadline - performance.now()));
  const withinDeadline = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (expired || performance.now() >= deadline) {
      expired = true;
      terminate();
      throw deadlineFailure;
    }
    return Promise.race([Promise.resolve().then(operation), deadlinePromise]);
  };

  try {
    client = createClient(connectionString);
    await withinDeadline(() => client!.connect());
    phase = "query";
    const identity = await withinDeadline(() => client!.query("SELECT session_user AS authenticated_role"));
    if (identity.rows.length !== 1 || identity.rows[0]?.authenticated_role !== EXPECTED_ROLE) {
      throw new ReaderFailure("UNAUTHORIZED_IDENTITY");
    }
    await withinDeadline(() => client!.query("BEGIN READ ONLY"));
    await withinDeadline(() => client!.query("SET LOCAL statement_timeout = '30s'"));
    await withinDeadline(() => client!.query("SET LOCAL lock_timeout = '5s'"));
    await withinDeadline(() => client!.query("SET LOCAL ROLE api_maintenance_reconciler"));
    const result = await withinDeadline(() => client!.query("SELECT api_maintenance.read_reconciliation_snapshot() AS snapshot"));
    if (result.rows.length !== 1 || !Object.hasOwn(result.rows[0]!, "snapshot")) {
      throw new ReaderFailure("SNAPSHOT_INVALID");
    }
    const value = result.rows[0]!.snapshot;
    let parsed: unknown = value;
    if (typeof value === "string") {
      try { parsed = JSON.parse(value); }
      catch { throw new ReaderFailure("SNAPSHOT_INVALID"); }
    }
    snapshot = validateReconciliationSnapshot(parsed, request.expectedGeneration);
    await withinDeadline(() => client!.query("COMMIT"));
  } catch (error) {
    code = error instanceof ReaderFailure ? error.code : phase === "connect" ? "CONNECTION_FAILED" : "DATABASE_FAILURE";
  } finally {
    if (client) {
      try {
        // Cleanup shares the original deadline. A hanging end() cannot hold
        // the caller indefinitely; on expiry the socket is force-closed.
        await withinDeadline(() => client!.end());
      } catch {
        code = expired || performance.now() >= deadline ? "DEADLINE_EXCEEDED" : "CLEANUP_FAILED";
        terminate();
      }
    }
    clearTimeout(timer);
  }
  if (expired || performance.now() >= deadline) code = "DEADLINE_EXCEEDED";
  if (code || !snapshot) {
    const failure = code ?? "DATABASE_FAILURE";
    return { ok: false, error: { code: failure, retryable: failure === "CONNECTION_FAILED" || failure === "DATABASE_FAILURE" || failure === "DEADLINE_EXCEEDED" } };
  }
  return { ok: true, snapshot };
}
