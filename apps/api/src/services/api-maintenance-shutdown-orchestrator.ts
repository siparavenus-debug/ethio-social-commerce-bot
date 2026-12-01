export interface ApiMaintenanceShutdownActivity {
  pendingAdmissionCount: number;
  activeAdmissionCount: number;
  pendingApplicationWorkCount: number;
  activeApplicationExecutionCount: number;
  activeMaintenanceOperationCount: number;
  shutdownReportingFailureCount: number;
  unresolvedAdmissionCount: number;
}

export interface ApiMaintenanceShutdownClosure {
  newlyFencedAdmissionCount: number;
  reportingFailureCount: number;
}

export interface ApiMaintenanceShutdownOrchestratorOptions {
  control: {
    isShuttingDown(): boolean;
    isAdmissionOpen(): boolean;
    isProcessingOpen(): boolean;
    getRemainingProcessingMs(): number;
    getRemainingOverallMs(): number;
  };

  server: {
    close(callback: (error?: Error) => void): unknown;
    closeAllConnections(): void;
  };

  getActivity(): ApiMaintenanceShutdownActivity;

  closeProcessing(): ApiMaintenanceShutdownClosure;

  disconnectPrisma(): Promise<unknown>;

  closeMaintenancePool(): Promise<unknown>;

  reportOutcome(
    outcome: ApiMaintenanceShutdownOutcome
  ): void;

  exit(code: 0 | 1): void;
}

export type ApiMaintenanceCleanupStatus =
  | "NOT_STARTED"
  | "PENDING"
  | "CONFIRMED"
  | "FAILED";

export type ApiMaintenanceShutdownReason =
  | "GRACEFUL"
  | "PROCESSING_DEADLINE"
  | "CLEANUP_FAILURE"
  | "OVERALL_DEADLINE"
  | "COORDINATION_FAILURE";

export interface ApiMaintenanceShutdownOutcome {
  reason: ApiMaintenanceShutdownReason;
  exitCode: 0 | 1;
  gracefulProcessing: boolean;
  processingClosureConfirmed: boolean;
  forcedHttpClosure: boolean;
  http: ApiMaintenanceCleanupStatus;
  prisma: ApiMaintenanceCleanupStatus;
  maintenancePool: ApiMaintenanceCleanupStatus;
  newlyFencedAdmissionCount: number;
  activity: ApiMaintenanceShutdownActivity | null;
}

const ACTIVITY_POLL_INTERVAL_MS = 50;

function isValidActivity(
  activity: ApiMaintenanceShutdownActivity
): boolean {
  return [
    activity.pendingAdmissionCount,
    activity.activeAdmissionCount,
    activity.pendingApplicationWorkCount,
    activity.activeApplicationExecutionCount,
    activity.activeMaintenanceOperationCount,
    activity.shutdownReportingFailureCount,
    activity.unresolvedAdmissionCount
  ].every(
    (count) =>
      Number.isSafeInteger(count) &&
      count >= 0
  );
}

function isRuntimeDrained(
  activity: ApiMaintenanceShutdownActivity
): boolean {
  return (
    activity.pendingAdmissionCount === 0 &&
    activity.activeAdmissionCount === 0 &&
    activity.pendingApplicationWorkCount === 0 &&
    activity.activeApplicationExecutionCount === 0 &&
    activity.activeMaintenanceOperationCount === 0
  );
}

function waitForActivity(
  milliseconds: number
): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

export function createApiMaintenanceShutdownOrchestrator(
  options: ApiMaintenanceShutdownOrchestratorOptions
): {
  run(): Promise<void>;
} {
  let execution: Promise<void> | undefined;

  let finished = false;

  let gracefulProcessing = false;
  let processingClosureAttempted = false;
  let processingClosureConfirmed = false;
  let forcedHttpClosure = false;

  let http: ApiMaintenanceCleanupStatus =
    "NOT_STARTED";

  let prisma: ApiMaintenanceCleanupStatus =
    "NOT_STARTED";

  let maintenancePool: ApiMaintenanceCleanupStatus =
    "NOT_STARTED";

  let initialUnresolvedAdmissionCount: number | undefined;

  let newlyFencedAdmissionCount = 0;
  let reportingFailureCount = 0;
  let coordinationFailure = false;
  let forcedHttpFailure = false;

  let watchdog:
    | ReturnType<typeof setTimeout>
    | undefined;

  function readActivity():
    ApiMaintenanceShutdownActivity {
    const activity = options.getActivity();

    if (!isValidActivity(activity)) {
      throw new Error(
        "Invalid maintenance shutdown activity."
      );
    }

    return activity;
  }

  function finish(
    reason: ApiMaintenanceShutdownReason
  ): void {
    if (finished) {
      return;
    }

    finished = true;

    if (watchdog !== undefined) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }

    let activity:
      | ApiMaintenanceShutdownActivity
      | null = null;

    try {
      activity = readActivity();
    } catch {
      coordinationFailure = true;
    }

    let finalReason = reason;

    if (
      finalReason !== "OVERALL_DEADLINE" &&
      coordinationFailure
    ) {
      finalReason = "COORDINATION_FAILURE";
    }

    if (
      finalReason === "GRACEFUL" &&
      (
        !gracefulProcessing ||
        !processingClosureConfirmed ||
        forcedHttpClosure ||
        http !== "CONFIRMED" ||
        prisma !== "CONFIRMED" ||
        maintenancePool !== "CONFIRMED" ||
        newlyFencedAdmissionCount !== 0 ||
        reportingFailureCount !== 0 ||
        activity === null ||
        !isRuntimeDrained(activity) ||
        initialUnresolvedAdmissionCount === undefined ||
        activity.unresolvedAdmissionCount !==
          initialUnresolvedAdmissionCount ||
        activity.shutdownReportingFailureCount !== 0
      )
    ) {
      finalReason = "CLEANUP_FAILURE";
    }

    let exitCode: 0 | 1 =
      finalReason === "GRACEFUL" ? 0 : 1;

    const outcome: ApiMaintenanceShutdownOutcome = {
      reason: finalReason,
      exitCode,
      gracefulProcessing,
      processingClosureConfirmed,
      forcedHttpClosure,
      http,
      prisma,
      maintenancePool,
      newlyFencedAdmissionCount,
      activity
    };

    try {
      options.reportOutcome(outcome);
    } catch {
      exitCode = 1;
    }

    options.exit(exitCode);
  }

  function closeHttp(): void {
    if (http !== "NOT_STARTED") {
      return;
    }

    http = "PENDING";

    try {
      options.server.close((error) => {
        if (http !== "PENDING") {
          return;
        }

        http = error
          ? "FAILED"
          : "CONFIRMED";
      });
    } catch {
      http = "FAILED";
    }
  }

  function closeProcessing(): void {
    if (processingClosureAttempted) {
      return;
    }

    processingClosureAttempted = true;

    try {
      const closure = options.closeProcessing();

      processingClosureConfirmed = true;

      newlyFencedAdmissionCount =
        closure.newlyFencedAdmissionCount;

      reportingFailureCount =
        closure.reportingFailureCount;
    } catch {
      coordinationFailure = true;
    }
  }

  function forceHttpClosure(): void {
    if (
      forcedHttpClosure ||
      http === "CONFIRMED"
    ) {
      return;
    }

    forcedHttpClosure = true;

    try {
      options.server.closeAllConnections();
    } catch {
      forcedHttpFailure = true;
    }
  }

  function startPrismaCleanup(): void {
    if (prisma !== "NOT_STARTED") {
      return;
    }

    prisma = "PENDING";

    try {
      void Promise.resolve(
        options.disconnectPrisma()
      ).then(
        () => {
          prisma = "CONFIRMED";
        },
        () => {
          prisma = "FAILED";
        }
      );
    } catch {
      prisma = "FAILED";
    }
  }

  function startPoolCleanup(): void {
    if (maintenancePool !== "NOT_STARTED") {
      return;
    }

    maintenancePool = "PENDING";

    try {
      void Promise.resolve(
        options.closeMaintenancePool()
      ).then(
        () => {
          maintenancePool = "CONFIRMED";
        },
        () => {
          maintenancePool = "FAILED";
        }
      );
    } catch {
      maintenancePool = "FAILED";
    }
  }

  function cleanupSettled(): boolean {
    return (
      (http === "CONFIRMED" || http === "FAILED") &&
      (
        prisma === "CONFIRMED" ||
        prisma === "FAILED"
      ) &&
      (
        maintenancePool === "CONFIRMED" ||
        maintenancePool === "FAILED"
      )
    );
  }

  function handleOverallDeadline(): void {
    if (finished) {
      return;
    }

    const remaining =
      options.control.getRemainingOverallMs();

    if (remaining > 0) {
      watchdog = setTimeout(
        handleOverallDeadline,
        Math.ceil(remaining)
      );

      return;
    }

    if (!processingClosureConfirmed) {
      closeProcessing();
    }

    forceHttpClosure();

    finish("OVERALL_DEADLINE");
  }

  async function execute(): Promise<void> {
    if (
      !options.control.isShuttingDown() ||
      options.control.isAdmissionOpen()
    ) {
      throw new Error(
        "Shutdown admission cutoff is not established."
      );
    }

    watchdog = setTimeout(
      handleOverallDeadline,
      Math.ceil(
        options.control.getRemainingOverallMs()
      )
    );

    try {
      closeHttp();

      if (initialUnresolvedAdmissionCount === undefined) {
        throw new Error(
          "Initial shutdown activity was not confirmed."
        );
      }

      while (
        !finished &&
        options.control.isProcessingOpen() &&
        options.control.getRemainingOverallMs() > 0
      ) {
        const activity = readActivity();

        if (isRuntimeDrained(activity)) {
          if (http === "CONFIRMED") {
            gracefulProcessing = true;
            break;
          }

          if (http === "FAILED") {
            break;
          }
        }

        const remaining = Math.min(
          options.control.getRemainingProcessingMs(),
          options.control.getRemainingOverallMs()
        );

        if (remaining <= 0) {
          break;
        }

        await waitForActivity(
          Math.min(
            ACTIVITY_POLL_INTERVAL_MS,
            Math.ceil(remaining)
          )
        );
      }

      if (finished) {
        return;
      }

      closeProcessing();

      if (!processingClosureConfirmed) {
        forceHttpClosure();
        finish("COORDINATION_FAILURE");
        return;
      }

      if (!gracefulProcessing) {
        forceHttpClosure();
      }

      if (
        options.control.getRemainingOverallMs() <= 0
      ) {
        finish("OVERALL_DEADLINE");
        return;
      }

      startPrismaCleanup();
      startPoolCleanup();

      while (!finished) {
        const remaining =
          options.control.getRemainingOverallMs();

        if (remaining <= 0) {
          finish("OVERALL_DEADLINE");
          return;
        }

        if (cleanupSettled()) {
          const cleanupFailed =
            http !== "CONFIRMED" ||
            prisma !== "CONFIRMED" ||
            maintenancePool !== "CONFIRMED" ||
            forcedHttpFailure ||
            reportingFailureCount !== 0;

          if (cleanupFailed) {
            finish("CLEANUP_FAILURE");
          } else if (!gracefulProcessing) {
            finish("PROCESSING_DEADLINE");
          } else {
            finish("GRACEFUL");
          }

          return;
        }

        await waitForActivity(
          Math.min(
            ACTIVITY_POLL_INTERVAL_MS,
            Math.ceil(remaining)
          )
        );
      }
    } catch {
      coordinationFailure = true;

      if (!finished) {
        closeProcessing();
        forceHttpClosure();

        finish("COORDINATION_FAILURE");
      }
    }
  }

  return {
    run(): Promise<void> {
      if (execution !== undefined) {
        return execution;
      }

      // Assign the shared execution before entering
      // orchestration, including reentrant callers.
      execution = Promise.resolve().then(execute);

      // Capture the baseline synchronously before the
      // asynchronous shutdown execution can begin.
      if (
        options.control.isShuttingDown() &&
        !options.control.isAdmissionOpen()
      ) {
        try {
          initialUnresolvedAdmissionCount =
            readActivity().unresolvedAdmissionCount;
        } catch {
          coordinationFailure = true;
        }
      }

      return execution;
    }
  };
}
