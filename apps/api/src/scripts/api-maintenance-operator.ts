import {
  executeMaintenanceOperator,
  type MaintenanceOperatorAction,
  type MaintenanceOperatorOutcome,
  type MaintenanceOperatorRequest
} from "../services/api-maintenance-operator";

export type MaintenanceOperatorExecutor = (
  request: MaintenanceOperatorRequest,
  connectionString: string | undefined
) => Promise<MaintenanceOperatorOutcome>;

export interface MaintenanceOperatorCliResult {
  exitCode: 0 | 1 | 2;
  output: string;
}

const ACTIONS: Readonly<
  Record<string, MaintenanceOperatorAction>
> = Object.freeze({
  activate: "ACTIVATE",
  abort: "ABORT",
  release: "RELEASE"
});

const SAFE_REASON_CODES = new Set([
  "INVALID_REQUEST",
  "INVALID_OPERATOR_CONFIGURATION",
  "OPERATOR_CONNECTION_FAILED",
  "TRANSACTION_START_FAILED",
  "TRANSACTION_CONFIGURATION_FAILED",
  "OPERATOR_IDENTITY_REJECTED",
  "OPERATOR_MEMBERSHIP_REJECTED",
  "OPERATOR_ROLE_REJECTED",
  "CONTROL_OPERATION_REJECTED",
  "INVALID_CONTROL_RESULT",
  "TRANSACTION_ROLLED_BACK",
  "COMMIT_OUTCOME_UNKNOWN",
  "CONTROL_OUTCOME_UNCONFIRMED"
]);

export function parseMaintenanceOperatorArguments(
  args: readonly string[]
): MaintenanceOperatorRequest | undefined {
  if (
    args.length !== 3 ||
    args[1] !== "--reason" ||
    !Object.prototype.hasOwnProperty.call(
      ACTIONS,
      args[0]
    )
  ) {
    return undefined;
  }

  const reason = args[2];

  if (
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.includes("\0") ||
    reason.trimStart().startsWith("--")
  ) {
    return undefined;
  }

  return {
    action: ACTIONS[args[0]],
    reason: reason.trim()
  };
}

export async function runMaintenanceOperatorCli(
  args: readonly string[],
  environment: Readonly<
    Record<string, string | undefined>
  >,
  executor: MaintenanceOperatorExecutor =
    executeMaintenanceOperator
): Promise<MaintenanceOperatorCliResult> {
  const request =
    parseMaintenanceOperatorArguments(args);

  if (!request) {
    return {
      exitCode: 1,
      output: JSON.stringify({
        outcome: "REJECTED",
        reasonCode: "INVALID_ARGUMENTS"
      })
    };
  }

  const action = request.action;

  const connectionString =
    environment.API_MAINTENANCE_OPERATOR_DATABASE_URL;

  if (
    typeof connectionString !== "string" ||
    !connectionString.trim()
  ) {
    return {
      exitCode: 1,
      output: JSON.stringify({
        operation: action,
        outcome: "REJECTED",
        reasonCode: "INVALID_OPERATOR_CONFIGURATION"
      })
    };
  }

  try {
    const result = await executor(
      request,
      connectionString
    );

    if (
      result.outcome === "CONFIRMED_SUCCESS" &&
      typeof result.generation === "number" &&
      Number.isInteger(result.generation) &&
      result.generation >= 0 &&
      result.generation <= 2147483647
    ) {
      return {
        exitCode: 0,
        output: JSON.stringify({
          operation: action,
          outcome: "CONFIRMED_SUCCESS",
          generation: result.generation,
          ...(result.cleanupWarning === true
            ? { cleanupWarning: true }
            : {})
        })
      };
    }

    if (
      result.outcome === "REJECTED" ||
      result.outcome === "UNCONFIRMED"
    ) {
      return {
        exitCode:
          result.outcome === "REJECTED" ? 1 : 2,
        output: JSON.stringify({
          operation: action,
          outcome: result.outcome,
          reasonCode: SAFE_REASON_CODES.has(
            result.reasonCode
          )
            ? result.reasonCode
            : "OPERATOR_EXECUTION_FAILURE",
          ...(result.cleanupWarning === true
            ? { cleanupWarning: true }
            : {})
        })
      };
    }

    return {
      exitCode: 2,
      output: JSON.stringify({
        operation: action,
        outcome: "UNCONFIRMED",
        reasonCode: "INVALID_EXECUTION_OUTCOME"
      })
    };
  } catch {
    // An unexpected executor failure must not be
    // interpreted as proof that no mutation occurred.
    return {
      exitCode: 2,
      output: JSON.stringify({
        operation: action,
        outcome: "UNCONFIRMED",
        reasonCode: "OPERATOR_EXECUTION_FAILURE"
      })
    };
  }
}

function terminateWithOutput(
  result: MaintenanceOperatorCliResult
): void {
  const exitCode = result.exitCode;

  // Bound output flushing so an unavailable output
  // consumer cannot keep the process alive indefinitely.
  const fallback = setTimeout(() => {
    process.exit(exitCode);
  }, 1_000);

  try {
    process.stdout.write(
      result.output + "\n",
      () => {
        clearTimeout(fallback);
        process.exit(exitCode);
      }
    );
  } catch {
    clearTimeout(fallback);
    process.exit(exitCode);
  }
}

if (require.main === module) {
  void runMaintenanceOperatorCli(
    process.argv.slice(2),
    process.env
  ).then(
    terminateWithOutput,
    () => {
      terminateWithOutput({
        exitCode: 2,
        output: JSON.stringify({
          outcome: "UNCONFIRMED",
          reasonCode: "OPERATOR_EXECUTION_FAILURE"
        })
      });
    }
  );
}
