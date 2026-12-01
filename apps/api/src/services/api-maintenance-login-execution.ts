import type { Request } from "express";

import {
  ApiMaintenanceRequestExecution
} from "./api-maintenance-request-execution.js";

export type MaintenanceLoginResult<User> =
  | {
      status: 200;
      body: {
        token: string;
        user: User;
      };
    }
  | {
      status: 401;
      body: {
        error: string;
      };
    };

export interface MaintenanceLoginOperations<User> {
  authenticate: () => Promise<User | null>;
  createToken: (user: User) => string;
}

export class ApiMaintenanceLoginExecution {
  constructor(
    private readonly execution:
      ApiMaintenanceRequestExecution
  ) {}

  async execute<User>(
    request: Request,
    operations: MaintenanceLoginOperations<User>
  ): Promise<MaintenanceLoginResult<User>> {
    const result = await this.execution.execute(
      request,
      "auth-login",
      async (): Promise<MaintenanceLoginResult<User>> => {
        const user = await operations.authenticate();

        if (!user) {
          return {
            status: 401,
            body: {
              error: "Invalid email or password"
            }
          };
        }

        const token = operations.createToken(user);

        return {
          status: 200,
          body: {
            token,
            user
          }
        };
      },
      () => "UNRESOLVED"
    );

    return result.value;
  }
}
