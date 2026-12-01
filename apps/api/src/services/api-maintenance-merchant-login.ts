import type { RequestHandler } from "express";

import {
  ApiMaintenanceLoginExecution
} from "./api-maintenance-login-execution.js";

import {
  createMaintenanceLoginHandler
} from "./api-maintenance-login-handler.js";

import type {
  MaintenanceLoginUser
} from "./api-maintenance-login-handler.js";

export interface MerchantLoginIntegrationDependencies<
  User extends MaintenanceLoginUser
> {
  execution: ApiMaintenanceLoginExecution;

  authenticate: (
    email: string,
    password: string
  ) => Promise<User | null>;

  createToken: (user: User) => string;
}

export function createMaintenanceMerchantLogin<
  User extends MaintenanceLoginUser
>(
  dependencies: MerchantLoginIntegrationDependencies<User>
): RequestHandler {
  return createMaintenanceLoginHandler({
    execution: dependencies.execution,
    authenticate: dependencies.authenticate,
    createToken: dependencies.createToken
  });
}