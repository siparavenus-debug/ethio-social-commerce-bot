
import { Router } from "express";
import type { Request } from "express";
import type { ApiMaintenanceRuntime } from "../services/api-maintenance-runtime.js";
import { createMaintenanceOrdinaryMiddleware } from "../services/api-maintenance-ordinary-middleware.js";
import { createMaintenanceOrdinaryRouteChain } from "../services/api-maintenance-ordinary-route-chain.js";
import {
  prisma,
  PaymentProvider,
  PaymentMethodStatus
} from "@ethio-commerce/database";

import {
  requireAuth,
  requireMerchantAccess,
  requireRole
} from "../middleware/auth.js";

import {
requireMerchantEntitlement
} from "../middleware/subscription-entitlement.js";

export function createPaymentMethodsRouter(
  runtime: ApiMaintenanceRuntime,
  reportUnresolved: (error: unknown, request: Request) => void
) {
const router = Router();

router.use(createMaintenanceOrdinaryMiddleware(
  runtime, "payment-methods:requireAuth", requireAuth, reportUnresolved
));

router.get("/:merchantId/payment-methods", ...createMaintenanceOrdinaryRouteChain(
  runtime, "GET /merchants/:merchantId/payment-methods",
  [requireMerchantAccess], async (req, res) => {
  try {
    const merchantId = String(req.params.merchantId);

    const merchant = await prisma.merchant.findUnique({
      where: {
        id: merchantId
      }
    });

    if (!merchant) {
      res.status(404).json({
        error: "Merchant not found"
      });
      return;
    }

    const paymentMethods = await prisma.paymentMethod.findMany({
      where: {
        merchantId
      },
      orderBy: {
        createdAt: "desc"
      }
    });

    res.json(paymentMethods);
  } catch (error) {
    console.error("Failed to list payment methods:", error);

    res.status(500).json({
      error: "Failed to list payment methods"
    });
  }}, reportUnresolved)
);

router.post(
  "/:merchantId/payment-methods",
  ...createMaintenanceOrdinaryRouteChain(
    runtime, "POST /merchants/:merchantId/payment-methods",
    [requireMerchantAccess, requireMerchantEntitlement(
      "MUTATE_COMMERCE_CONFIG"
    ), requireRole("OWNER", "ADMIN")],
    async (req, res) => {
    try {
      const merchantId = String(req.params.merchantId);
      const {
        provider,
        accountName,
        accountNumber,
        status
      } = req.body;

      const merchant = await prisma.merchant.findUnique({
        where: {
          id: merchantId
        }
      });

      if (!merchant) {
        res.status(404).json({
          error: "Merchant not found"
        });
        return;
      }

      if (
        typeof provider !== "string" ||
        !Object.values(PaymentProvider).includes(
          provider as PaymentProvider
        )
      ) {
        res.status(400).json({
          error: "provider must be TELEBIRR, CBE_BIRR, or OTHER"
        });
        return;
      }

      if (
        typeof accountName !== "string" ||
        accountName.trim().length === 0
      ) {
        res.status(400).json({
          error: "accountName is required"
        });
        return;
      }

      if (
        typeof accountNumber !== "string" ||
        accountNumber.trim().length === 0
      ) {
        res.status(400).json({
          error: "accountNumber is required"
        });
        return;
      }

      if (
        status !== undefined &&
        (typeof status !== "string" ||
          !Object.values(PaymentMethodStatus).includes(
            status as PaymentMethodStatus
          ))
      ) {
        res.status(400).json({
          error: "status must be ACTIVE or INACTIVE"
        });
        return;
      }

      const paymentMethod =
        await prisma.$transaction(
          async (tx) => {
            const createdPaymentMethod =
              await tx.paymentMethod.create({
                data: {
                  merchantId,
                  provider:
                    provider as PaymentProvider,
                  accountName:
                    accountName.trim(),
                  accountNumber:
                    accountNumber.trim(),
                  status:
                    status === undefined
                      ? PaymentMethodStatus.ACTIVE
                      : (status as PaymentMethodStatus)
                }
              });

            await tx.auditLog.create({
              data: {
                merchantId,
                actorUserId:
                  req.auth!.id,
                action:
                  "PAYMENT_METHOD_CREATED",
                entityType:
                  "PAYMENT_METHOD",
                entityId:
                  createdPaymentMethod.id
              }
            });

            return createdPaymentMethod;
          }
        );

      res.status(201).json(paymentMethod);
    } catch (error) {
      console.error("Failed to create payment method:", error);

      if (
        error instanceof Error &&
        error.message.includes("Unique constraint")
      ) {
        res.status(409).json({
          error: "A payment method for this provider already exists"
        });
        return;
      }

      res.status(500).json({
        error: "Failed to create payment method"
      });
    }
  }, reportUnresolved));

router.patch(
  "/:merchantId/payment-methods/:paymentMethodId",
  ...createMaintenanceOrdinaryRouteChain(
    runtime, "PATCH /merchants/:merchantId/payment-methods/:paymentMethodId",
    [requireMerchantAccess, requireMerchantEntitlement(
      "MUTATE_COMMERCE_CONFIG"
    ), requireRole("OWNER", "ADMIN")],
    async (req, res) => {
    try {
      const merchantId = String(req.params.merchantId);
      const paymentMethodId = String(req.params.paymentMethodId);

      const {
        accountName,
        accountNumber,
        status
      } = req.body;

      const existing = await prisma.paymentMethod.findFirst({
        where: {
          id: paymentMethodId,
          merchantId
        }
      });

      if (!existing) {
        res.status(404).json({
          error: "Payment method not found"
        });
        return;
      }

      if (
        accountName !== undefined &&
        (typeof accountName !== "string" ||
          accountName.trim().length === 0)
      ) {
        res.status(400).json({
          error: "accountName must be a non-empty string"
        });
        return;
      }

      if (
        accountNumber !== undefined &&
        (typeof accountNumber !== "string" ||
          accountNumber.trim().length === 0)
      ) {
        res.status(400).json({
          error: "accountNumber must be a non-empty string"
        });
        return;
      }

      if (
        status !== undefined &&
        (typeof status !== "string" ||
          !Object.values(PaymentMethodStatus).includes(
            status as PaymentMethodStatus
          ))
      ) {
        res.status(400).json({
          error: "status must be ACTIVE or INACTIVE"
        });
        return;
      }

      const changedFields: string[] = [];

      if (accountName !== undefined) {
        changedFields.push(
          "accountName"
        );
      }

      if (accountNumber !== undefined) {
        changedFields.push(
          "accountNumber"
        );
      }

      if (status !== undefined) {
        changedFields.push(
          "status"
        );
      }

      const paymentMethod =
        await prisma.$transaction(
          async (tx) => {
            const updatedPaymentMethod =
              await tx.paymentMethod.update({
                where: {
                  id:
                    paymentMethodId
                },
                data: {
                  ...(accountName !== undefined
                    ? {
                      accountName:
                        accountName.trim()
                    }
                    : {}),
                  ...(accountNumber !== undefined
                    ? {
                      accountNumber:
                        accountNumber.trim()
                    }
                    : {}),
                  ...(status !== undefined
                    ? {
                      status:
                        status as PaymentMethodStatus
                    }
                    : {})
                }
              });

            if (changedFields.length > 0) {
              await tx.auditLog.create({
                data: {
                  merchantId,
                  actorUserId:
                    req.auth!.id,
                  action:
                    "PAYMENT_METHOD_UPDATED",
                  entityType:
                    "PAYMENT_METHOD",
                  entityId:
                    updatedPaymentMethod.id,
                  metadata: {
                    changedFields
                  }
                }
              });
            }

            return updatedPaymentMethod;
          }
        );

      res.json(paymentMethod);
    } catch (error) {
      console.error(
        "Failed to update payment method:",
        error
      );

      res.status(500).json({
        error: "Failed to update payment method"
      });
    }
  }, reportUnresolved)
);

return router;
}
