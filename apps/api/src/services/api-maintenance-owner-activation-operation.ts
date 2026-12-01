import { createHash } from "node:crypto";

import {
  prisma
} from "@ethio-commerce/database";

import {
  hashPassword
} from "./auth.js";

import type {
  OwnerActivationInput,
  OwnerActivationResponse
} from "./api-maintenance-owner-activation.js";

type ActivationDatabase = Pick<
  typeof prisma,
  "merchantOwnerActivation" | "$transaction"
>;

export interface OwnerActivationOperationDependencies {
  database?: ActivationDatabase;
  hash?: (password: string) => Promise<string>;
  now?: () => Date;
}

export function createOwnerActivationOperation(
  dependencies: OwnerActivationOperationDependencies = {}
): (
  input: OwnerActivationInput
) => Promise<OwnerActivationResponse> {
  const database = dependencies.database ?? prisma;
  const hash = dependencies.hash ?? hashPassword;
  const now = dependencies.now ?? (() => new Date());

  return async input => {
    const tokenHash = createHash("sha256")
      .update(input.token)
      .digest("hex");

    const invitation =
      await database.merchantOwnerActivation.findUnique({
        where: { tokenHash }
      });

    if (
      !invitation ||
      invitation.consumedAt ||
      invitation.expiresAt <= now()
    ) {
      return {
        status: 400,
        body: {
          error: "Invalid or expired activation invitation"
        }
      };
    }

    const passwordHash = await hash(input.password);

    const result = await database.$transaction(
      async tx => {
        const claimed =
          await tx.merchantOwnerActivation.updateMany({
            where: {
              id: invitation.id,
              consumedAt: null,
              expiresAt: { gt: now() }
            },
            data: {
              consumedAt: now()
            }
          });

        if (claimed.count !== 1) {
          return null;
        }

        const owner = await tx.merchantUser.create({
          data: {
            merchantId: invitation.merchantId,
            email: invitation.ownerEmail.trim().toLowerCase(),
            displayName: invitation.ownerDisplayName,
            passwordHash,
            role: "OWNER"
          }
        });

        await tx.auditLog.create({
          data: {
            merchantId: invitation.merchantId,
            actorUserId: owner.id,
            action: "MERCHANT_OWNER_ACTIVATED",
            entityType: "MERCHANT_USER",
            entityId: owner.id
          }
        });

        return owner;
      }
    );

    if (!result) {
      return {
        status: 400,
        body: {
          error: "Invalid or expired activation invitation"
        }
      };
    }

    return {
      status: 200,
      body: {
        message: "Merchant owner activated successfully"
      }
    };
  };
}