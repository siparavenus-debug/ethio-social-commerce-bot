import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";

import {
  createApiMaintenanceShutdownOrchestrator,
  type ApiMaintenanceShutdownActivity,
  type ApiMaintenanceShutdownOutcome
} from "../src/services/api-maintenance-shutdown-orchestrator.js";

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;

  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function setup() {
  const events: string[] = [];

  let shuttingDown = true;
  let processingClosed = false;

  const activity: ApiMaintenanceShutdownActivity = {
    pendingAdmissionCount: 0,
    activeAdmissionCount: 0,
    pendingApplicationWorkCount: 0,
    activeApplicationExecutionCount: 0,
    activeMaintenanceOperationCount: 0,
    shutdownReportingFailureCount: 0,
    unresolvedAdmissionCount: 0
  };

  let httpCallback:
    | ((error?: Error) => void)
    | undefined;

  const control = {
    isShuttingDown: () => shuttingDown,
    isAdmissionOpen: () => !shuttingDown,
    isProcessingOpen: () =>
      !processingClosed && Date.now() < 20000,
    getRemainingProcessingMs: () =>
      Math.max(0, 20000 - Date.now()),
    getRemainingOverallMs: () =>
      Math.max(0, 30000 - Date.now())
  };

  const close = vi.fn(
    (callback: (error?: Error) => void) => {
      events.push("http.close");
      httpCallback = callback;
    }
  );

  const closeAllConnections = vi.fn(() => {
    events.push("http.force");
    httpCallback?.();
  });

  const getActivity = vi.fn(() => ({
    ...activity
  }));

  const closeProcessing = vi.fn(() => {
    events.push("processing.close");
    processingClosed = true;

    const fenced = activity.activeAdmissionCount;

    activity.activeAdmissionCount = 0;
    activity.unresolvedAdmissionCount += fenced;

    return {
      newlyFencedAdmissionCount: fenced,
      reportingFailureCount:
        activity.shutdownReportingFailureCount
    };
  });

  const disconnectPrisma = vi.fn(async () => {
    events.push("prisma.disconnect");
  });

  const closeMaintenancePool = vi.fn(async () => {
    events.push("pool.end");
  });

  const reportOutcome = vi.fn(
    (_outcome: ApiMaintenanceShutdownOutcome) => {
      events.push("report");
    }
  );

  const exit = vi.fn((_code: 0 | 1) => {
    events.push("exit");
  });

  const orchestrator =
    createApiMaintenanceShutdownOrchestrator({
      control,
      server: {
        close,
        closeAllConnections
      },
      getActivity,
      closeProcessing,
      disconnectPrisma,
      closeMaintenancePool,
      reportOutcome,
      exit
    });

  return {
    activity,
    events,
    control,
    close,
    closeAllConnections,
    getActivity,
    closeProcessing,
    disconnectPrisma,
    closeMaintenancePool,
    reportOutcome,
    exit,
    orchestrator,

    setShuttingDown(value: boolean) {
      shuttingDown = value;
    },

    confirmHttp(error?: Error) {
      if (!httpCallback) {
        throw new Error("HTTP closure not initiated.");
      }

      httpCallback(error);
    },

    outcome() {
      expect(reportOutcome).toHaveBeenCalledTimes(1);
      return reportOutcome.mock.calls[0]![0];
    }
  };
}

async function start(
  context: ReturnType<typeof setup>
) {
  const execution = context.orchestrator.run();

  await vi.advanceTimersByTimeAsync(0);

  return { execution };
}

async function advance(milliseconds: number) {
  await vi.advanceTimersByTimeAsync(milliseconds);
}

function expectNoDatabaseCleanup(
  context: ReturnType<typeof setup>
) {
  expect(
    context.disconnectPrisma
  ).not.toHaveBeenCalled();

  expect(
    context.closeMaintenancePool
  ).not.toHaveBeenCalled();
}

function expectCleanupOnce(
  context: ReturnType<typeof setup>
) {
  expect(context.close).toHaveBeenCalledTimes(1);
  expect(
    context.closeProcessing
  ).toHaveBeenCalledTimes(1);

  expect(
    context.disconnectPrisma
  ).toHaveBeenCalledTimes(1);

  expect(
    context.closeMaintenancePool
  ).toHaveBeenCalledTimes(1);

  expect(context.exit).toHaveBeenCalledTimes(1);
}

describe("bounded API maintenance shutdown orchestration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("G01 rejects execution before admission cutoff", async () => {
    const context = setup();

    context.setShuttingDown(false);

    await expect(
      context.orchestrator.run()
    ).rejects.toThrow(
      "Shutdown admission cutoff is not established."
    );

    expect(context.close).not.toHaveBeenCalled();
    expect(
      context.closeProcessing
    ).not.toHaveBeenCalled();

    expectNoDatabaseCleanup(context);
  });

  it("G02 performs graceful cleanup in the required order", async () => {
    const context = setup();

    const { execution } = await start(context);

    expect(
      context.control.isAdmissionOpen()
    ).toBe(false);

    expect(context.events).toEqual(["http.close"]);

    expectNoDatabaseCleanup(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expect(context.events).toEqual([
      "http.close",
      "processing.close",
      "prisma.disconnect",
      "pool.end",
      "report",
      "exit"
    ]);

    expectCleanupOnce(context);

    expect(
      context.closeAllConnections
    ).not.toHaveBeenCalled();

    expect(context.outcome()).toMatchObject({
      reason: "GRACEFUL",
      exitCode: 0,
      gracefulProcessing: true,
      processingClosureConfirmed: true,
      forcedHttpClosure: false,
      http: "CONFIRMED",
      prisma: "CONFIRMED",
      maintenancePool: "CONFIRMED"
    });

    expect(context.exit).toHaveBeenCalledWith(0);
  });

  const blockingCounters = [
    ["G03", "pendingAdmissionCount"],
    ["G04", "activeAdmissionCount"],
    ["G05", "pendingApplicationWorkCount"],
    ["G06", "activeApplicationExecutionCount"],
    ["G07", "activeMaintenanceOperationCount"]
  ] as const;

  it.each(blockingCounters)(
    "%s waits for %s before database cleanup",
    async (_id, counter) => {
      const context = setup();

      context.activity[counter] = 1;

      const { execution } = await start(context);

      context.confirmHttp();

      await advance(10000);

      expectNoDatabaseCleanup(context);

      expect(
        context.closeProcessing
      ).not.toHaveBeenCalled();

      expect(context.exit).not.toHaveBeenCalled();

      context.activity[counter] = 0;

      await advance(100);
      await execution;

      expectCleanupOnce(context);
      expect(context.exit).toHaveBeenCalledWith(0);
    }
  );

  it("G08 preserves historical unresolved ownership without blocking cleanup", async () => {
    const context = setup();

    context.activity.unresolvedAdmissionCount = 2;

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "GRACEFUL",
      newlyFencedAdmissionCount: 0,
      activity: {
        unresolvedAdmissionCount: 2
      }
    });

    expect(context.exit).toHaveBeenCalledWith(0);
  });

  it("G25 rejects graceful success when ownership becomes unresolved during grace", async () => {
    const context = setup();

    context.activity.unresolvedAdmissionCount = 2;
    context.activity.activeAdmissionCount = 1;

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);

    expectNoDatabaseCleanup(context);

    context.activity.activeAdmissionCount = 0;
    context.activity.unresolvedAdmissionCount = 3;

    await advance(200);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      exitCode: 1,
      newlyFencedAdmissionCount: 0,
      activity: {
        activeAdmissionCount: 0,
        unresolvedAdmissionCount: 3
      }
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G26 captures unresolved baseline before asynchronous orchestration", async () => {
    const context = setup();

    context.activity.unresolvedAdmissionCount = 2;
    context.activity.activeAdmissionCount = 1;

    const execution = context.orchestrator.run();

    context.activity.activeAdmissionCount = 0;
    context.activity.unresolvedAdmissionCount = 3;

    await advance(0);

    context.confirmHttp();

    await advance(200);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      exitCode: 1,
      newlyFencedAdmissionCount: 0,
      activity: {
        unresolvedAdmissionCount: 3
      }
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G27 repeated shutdown requests cannot replace the unresolved baseline", async () => {
    const context = setup();

    context.activity.unresolvedAdmissionCount = 2;
    context.activity.activeAdmissionCount = 1;

    const { execution } = await start(context);

    context.activity.activeAdmissionCount = 0;
    context.activity.unresolvedAdmissionCount = 3;

    expect(context.orchestrator.run()).toBe(execution);

    context.confirmHttp();

    await advance(200);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      exitCode: 1,
      newlyFencedAdmissionCount: 0,
      activity: {
        unresolvedAdmissionCount: 3
      }
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G28 rejects unexpected disappearance of historical unresolved ownership", async () => {
    const context = setup();

    context.activity.unresolvedAdmissionCount = 2;

    const { execution } = await start(context);

    context.activity.unresolvedAdmissionCount = 1;

    context.confirmHttp();

    await advance(200);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      exitCode: 1,
      newlyFencedAdmissionCount: 0,
      activity: {
        unresolvedAdmissionCount: 1
      }
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G09 fences unfinished ownership before forced cleanup", async () => {
    const context = setup();

    context.activity.activeAdmissionCount = 1;
    context.activity.activeApplicationExecutionCount = 1;
    context.activity.pendingApplicationWorkCount = 1;

    const { execution } = await start(context);

    await advance(19999);

    expectNoDatabaseCleanup(context);

    expect(
      context.closeProcessing
    ).not.toHaveBeenCalled();

    await advance(101);
    await execution;

    expect(context.events).toEqual([
      "http.close",
      "processing.close",
      "http.force",
      "prisma.disconnect",
      "pool.end",
      "report",
      "exit"
    ]);

    expect(context.outcome()).toMatchObject({
      reason: "PROCESSING_DEADLINE",
      exitCode: 1,
      gracefulProcessing: false,
      newlyFencedAdmissionCount: 1,
      activity: {
        unresolvedAdmissionCount: 1,
        activeApplicationExecutionCount: 1,
        pendingApplicationWorkCount: 1
      }
    });

    expectCleanupOnce(context);
  });

  it("G10 shares one execution across duplicate invocations", async () => {
    const context = setup();

    const first = context.orchestrator.run();
    const second = context.orchestrator.run();

    expect(second).toBe(first);

    await advance(0);

    context.confirmHttp();

    await advance(100);
    await first;

    expect(context.orchestrator.run()).toBe(first);

    await advance(30000);

    expectCleanupOnce(context);
  });

  it("G11 bounds hanging HTTP closure", async () => {
    const context = setup();

    context.closeAllConnections.mockImplementation(
      () => {
        context.events.push("http.force");
      }
    );

    const { execution } = await start(context);

    await advance(29999);

    expect(context.exit).not.toHaveBeenCalled();

    await advance(1);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "OVERALL_DEADLINE",
      http: "PENDING",
      prisma: "CONFIRMED",
      maintenancePool: "CONFIRMED"
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G12 bounds hanging Prisma disconnection", async () => {
    const context = setup();
    const pending = deferred();

    context.disconnectPrisma.mockReturnValue(
      pending.promise
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(29999);

    expect(context.exit).not.toHaveBeenCalled();

    await advance(1);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "OVERALL_DEADLINE",
      prisma: "PENDING",
      maintenancePool: "CONFIRMED"
    });

    expectCleanupOnce(context);

    pending.resolve();
    await advance(100);

    expect(context.exit).toHaveBeenCalledTimes(1);
  });

  it("G13 bounds hanging maintenance pool closure", async () => {
    const context = setup();
    const pending = deferred();

    context.closeMaintenancePool.mockReturnValue(
      pending.promise
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(30000);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "OVERALL_DEADLINE",
      prisma: "CONFIRMED",
      maintenancePool: "PENDING"
    });

    expectCleanupOnce(context);

    pending.resolve();
    await advance(100);
  });

  it("G14 reports Prisma rejection conservatively", async () => {
    const context = setup();

    context.disconnectPrisma.mockRejectedValue(
      new Error("synthetic Prisma failure")
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      prisma: "FAILED",
      maintenancePool: "CONFIRMED"
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G15 reports maintenance pool rejection conservatively", async () => {
    const context = setup();

    context.closeMaintenancePool.mockRejectedValue(
      new Error("synthetic pool failure")
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      prisma: "CONFIRMED",
      maintenancePool: "FAILED"
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G16 preserves eligible processing after HTTP failure", async () => {
    const context = setup();

    context.activity.activeApplicationExecutionCount = 1;
    context.activity.activeAdmissionCount = 1;

    const { execution } = await start(context);

    context.confirmHttp(
      new Error("synthetic HTTP failure")
    );

    await advance(10000);

    expectNoDatabaseCleanup(context);

    expect(
      context.closeProcessing
    ).not.toHaveBeenCalled();

    context.activity.activeApplicationExecutionCount = 0;
    context.activity.activeAdmissionCount = 0;

    await advance(100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      http: "FAILED"
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G17 does not disconnect databases after unconfirmed processing closure", async () => {
    const context = setup();

    context.closeProcessing.mockImplementation(
      () => {
        throw new Error("synthetic closure failure");
      }
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expectNoDatabaseCleanup(context);

    expect(context.outcome()).toMatchObject({
      reason: "COORDINATION_FAILURE",
      processingClosureConfirmed: false,
      prisma: "NOT_STARTED",
      maintenancePool: "NOT_STARTED"
    });

    await advance(30000);

    expect(
      context.closeProcessing
    ).toHaveBeenCalledTimes(1);

    expect(context.exit).toHaveBeenCalledTimes(1);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G18 observes late cleanup rejection without retry", async () => {
    const context = setup();
    const pending = deferred();

    context.disconnectPrisma.mockReturnValue(
      pending.promise
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(30000);
    await execution;

    const originalOutcome = context.outcome();

    pending.reject(
      new Error("synthetic late rejection")
    );

    await advance(100);

    expectCleanupOnce(context);

    expect(context.outcome()).toEqual(
      originalOutcome
    );

    expect(originalOutcome).toMatchObject({
      reason: "OVERALL_DEADLINE",
      prisma: "PENDING"
    });
  });

  it("G19 treats shutdown reporting failure conservatively", async () => {
    const context = setup();

    context.activity.shutdownReportingFailureCount = 1;

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      activity: {
        shutdownReportingFailureCount: 1
      }
    });

    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G20 rejects invalid activity accounting", async () => {
    const context = setup();

    context.activity.pendingAdmissionCount = -1;

    const { execution } = await start(context);

    await execution;

    expectNoDatabaseCleanup(context);

    expect(context.outcome()).toMatchObject({
      reason: "COORDINATION_FAILURE",
      activity: null
    });

    expect(
      context.closeProcessing
    ).toHaveBeenCalledTimes(1);

    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G21 treats forced HTTP closure failure conservatively", async () => {
    const context = setup();

    context.closeAllConnections.mockImplementation(
      () => {
        context.confirmHttp();
        throw new Error("synthetic forced close failure");
      }
    );

    const { execution } = await start(context);

    await advance(20100);
    await execution;

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      forcedHttpClosure: true
    });

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G22 excludes raw resource errors from the shutdown outcome", async () => {
    const context = setup();

    const marker = "SYNTHETIC_PRIVATE_ERROR_MARKER";

    context.disconnectPrisma.mockRejectedValue(
      new Error(marker)
    );

    context.closeMaintenancePool.mockRejectedValue(
      new Error(marker)
    );

    const { execution } = await start(context);

    context.confirmHttp(new Error(marker));

    await advance(100);
    await execution;

    expect(
      JSON.stringify(context.outcome())
    ).not.toContain(marker);

    expect(context.outcome()).toMatchObject({
      reason: "CLEANUP_FAILURE",
      http: "FAILED",
      prisma: "FAILED",
      maintenancePool: "FAILED"
    });
  });

  it("G23 exits unsuccessfully when outcome reporting throws", async () => {
    const context = setup();

    context.reportOutcome.mockImplementation(
      () => {
        throw new Error("synthetic reporting failure");
      }
    );

    const { execution } = await start(context);

    context.confirmHttp();

    await advance(100);
    await execution;

    expectCleanupOnce(context);
    expect(context.exit).toHaveBeenCalledWith(1);
  });

  it("G24 retains the original deadline after delayed orchestration", async () => {
    const context = setup();
    const pending = deferred();

    context.closeMaintenancePool.mockReturnValue(
      pending.promise
    );

    vi.setSystemTime(25000);

    const { execution } = await start(context);

    await advance(4999);

    expect(context.exit).not.toHaveBeenCalled();

    await advance(1);
    await execution;

    expect(Date.now()).toBe(30000);

    expect(context.outcome()).toMatchObject({
      reason: "OVERALL_DEADLINE",
      maintenancePool: "PENDING"
    });

    expectCleanupOnce(context);

    pending.resolve();
    await advance(100);
  });
});
