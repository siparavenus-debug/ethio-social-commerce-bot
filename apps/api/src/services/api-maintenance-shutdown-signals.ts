import type {
  ApiMaintenanceShutdownControl,
  ApiMaintenanceShutdownSignal,
  ApiMaintenanceShutdownTiming
} from "./api-maintenance-shutdown-control.js";

export interface ApiMaintenanceShutdownSignalSource {
  on(
    signal: ApiMaintenanceShutdownSignal,
    listener: () => void
  ): unknown;

  removeListener(
    signal: ApiMaintenanceShutdownSignal,
    listener: () => void
  ): unknown;
}

export interface ApiMaintenanceShutdownSignalOptions {
  control: ApiMaintenanceShutdownControl;

  signalSource?: ApiMaintenanceShutdownSignalSource;

  onShutdown: (
    timing: ApiMaintenanceShutdownTiming
  ) => void | Promise<void>;

  onFailure: () => void;
}

/**
 * Register both shutdown signals against one local control.
 *
 * The first signal establishes the admission cutoff before
 * invoking asynchronous shutdown orchestration.
 *
 * Subsequent signals retain the original shutdown lifecycle.
 */
export function registerApiMaintenanceShutdownSignals(
  options: ApiMaintenanceShutdownSignalOptions
): () => void {
  const signalSource =
    options.signalSource ?? process;

  let disposed = false;

  const reportFailure = (): void => {
    options.onFailure();
  };

  const handleSignal = (
    signal: ApiMaintenanceShutdownSignal
  ): void => {
    if (disposed) {
      return;
    }

    if (!options.control.beginShutdown(signal)) {
      return;
    }

    const timing = options.control.getTiming();

    if (!timing) {
      reportFailure();
      return;
    }

    try {
      const result = options.onShutdown(timing);

      void Promise.resolve(result).catch(() => {
        reportFailure();
      });
    } catch {
      reportFailure();
    }
  };

  const handleSigterm = (): void => {
    handleSignal("SIGTERM");
  };

  const handleSigint = (): void => {
    handleSignal("SIGINT");
  };

  signalSource.on("SIGTERM", handleSigterm);

  try {
    signalSource.on("SIGINT", handleSigint);
  } catch (error) {
    signalSource.removeListener(
      "SIGTERM",
      handleSigterm
    );

    throw error;
  }

  return (): void => {
    if (disposed) {
      return;
    }

    disposed = true;

    signalSource.removeListener(
      "SIGTERM",
      handleSigterm
    );

    signalSource.removeListener(
      "SIGINT",
      handleSigint
    );
  };
}
