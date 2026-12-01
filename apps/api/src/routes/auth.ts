import { createHash } from "node:crypto";

import { Router } from "express";
import type { Request } from "express";
import type { ApiMaintenanceRuntime } from "../services/api-maintenance-runtime.js";
import { createMaintenanceOrdinaryRouteChain } from "../services/api-maintenance-ordinary-route-chain.js";
import { createMaintenanceMerchantLoginWiring } from "../services/api-maintenance-merchant-login-wiring.js";

import {
  prisma
} from "@ethio-commerce/database";

import {
  authenticateUser,
  createAuthToken,
  hashPassword,
  verifyPassword
} from "../services/auth.js";

import {
  requireAuth
} from "../middleware/auth.js";

export function createAuthRouter(
  runtime: ApiMaintenanceRuntime,
  reportUnresolved: (error: unknown, request: Request) => void
) {
const router = Router();

const maintenanceLoginWiring = createMaintenanceMerchantLoginWiring(runtime);

/*
 * POST /auth/activate-owner
 *
 * Redeem a single-use merchant owner invitation.
 */
router.post(
  "/activate-owner",
  maintenanceLoginWiring.sharedLoginLimiter,
  ...createMaintenanceOrdinaryRouteChain(
    runtime,
    "POST /auth/activate-owner",
    [],
    async (req, res) => {
    try {
      const token =
        typeof req.body?.token === "string"
          ? req.body.token.trim()
          : "";

      const password =
        typeof req.body?.password === "string"
          ? req.body.password
          : "";

      if (!token || password.length < 8) {
        res.status(400).json({
          error: "Valid activation token and password are required"
        });
        return;
      }

      const tokenHash = createHash("sha256")
        .update(token)
        .digest("hex");

      const invitation =
        await prisma.merchantOwnerActivation.findUnique({
          where: { tokenHash }
        });

      if (
        !invitation ||
        invitation.consumedAt ||
        invitation.expiresAt <= new Date()
      ) {
        res.status(400).json({
          error: "Invalid or expired activation invitation"
        });
        return;
      }

      const passwordHash =
        await hashPassword(password);

      const result = await prisma.$transaction(
        async (tx) => {
          const claimed =
            await tx.merchantOwnerActivation.updateMany({
              where: {
                id: invitation.id,
                consumedAt: null,
                expiresAt: { gt: new Date() }
              },
              data: {
                consumedAt: new Date()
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
        res.status(400).json({
          error: "Invalid or expired activation invitation"
        });
        return;
      }

      res.status(200).json({
        message: "Merchant owner activated successfully"
      });
    } catch (error) {
      if (
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2002"
      ) {
        res.status(400).json({
          error:
            "Invalid or unavailable activation invitation"
        });

        return;
      }

      console.error(
        "Merchant owner activation failed:",
        error
      );

      res.status(500).json({
        error:
          "Merchant owner activation failed"
      });
    }
    },
    reportUnresolved
  )
);

/*
 * POST /auth/login
 */
router.post(
  "/login",
  maintenanceLoginWiring.sharedLoginLimiter,
  maintenanceLoginWiring.merchantLoginHandler
);

/*
 * PATCH /auth/password
 *
 * An authenticated merchant user may change only their own
 * password. Successful rotation increments tokenVersion,
 * invalidating every previously issued merchant token.
 */
router.patch(
  "/password",
  ...createMaintenanceOrdinaryRouteChain(
    runtime,
    "PATCH /auth/password",
    [requireAuth],
    async (req, res) => {
    try {
      const userId =
        req.auth?.id;

      if (!userId) {
        res.status(401).json({
          error:
            "Authentication required"
        });

        return;
      }

      const currentPassword =
        typeof req.body?.currentPassword ===
        "string"
          ? req.body.currentPassword
          : "";

      const newPassword =
        typeof req.body?.newPassword ===
        "string"
          ? req.body.newPassword
          : "";

      if (
        !currentPassword ||
        !newPassword
      ) {
        res.status(400).json({
          error:
            "Current password and new password are required"
        });

        return;
      }

      if (newPassword.length < 8) {
        res.status(400).json({
          error:
            "New password must be at least 8 characters"
        });

        return;
      }

      const user =
        await prisma.merchantUser.findUnique({
          where: {
            id:
              userId
          },
          select: {
            passwordHash:
              true
          }
        });

      if (!user) {
        res.status(401).json({
          error:
            "Authentication required"
        });

        return;
      }

      const currentPasswordMatches =
        await verifyPassword(
          currentPassword,
          user.passwordHash
        );

      if (!currentPasswordMatches) {
        res.status(400).json({
          error:
            "Current password is incorrect"
        });

        return;
      }

      const passwordHash =
        await hashPassword(
          newPassword
        );

      await prisma.$transaction(
        async (tx) => {
          const updatedUser =
            await tx.merchantUser.update({
              where: {
                id:
                  userId
              },
              data: {
                passwordHash,
                tokenVersion: {
                  increment:
                    1
                }
              },
              select: {
                id: true,
                merchantId: true
              }
            });

          await tx.auditLog.create({
            data: {
              merchantId:
                updatedUser.merchantId,
              actorUserId:
                updatedUser.id,
              action:
                "MERCHANT_PASSWORD_CHANGED",
              entityType:
                "MERCHANT_USER",
              entityId:
                updatedUser.id
            }
          });
        }
      );

      res.json({
        message:
          "Password changed successfully"
      });
    } catch (error) {
      console.error(
        "Merchant password change failed:",
        error
      );

      res.status(500).json({
        error:
          "Password change failed"
      });
    }
    },
    reportUnresolved
  )
);

/*
 * GET /auth/me
 */
router.get(
  "/me",
  ...createMaintenanceOrdinaryRouteChain(
    runtime,
    "GET /auth/me",
    [requireAuth],
    async (req, res) => {
    if (!req.auth) {
      res.status(401).json({
        error:          "Authentication required"
      });

      return;
    }

    res.json({
      user: req.auth
    });
  },
    reportUnresolved
  )
);

return router;
}