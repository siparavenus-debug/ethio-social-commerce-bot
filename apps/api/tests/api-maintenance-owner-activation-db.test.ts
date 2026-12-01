import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@ethio-commerce/database";

import {
  requireTestDatabase
} from "./helpers/require-test-database.js";

import {
  createOwnerActivationOperation
} from "../src/services/api-maintenance-owner-activation-operation.js";

const PREFIX = `maintenance-owner-db-${randomUUID()}`;

const merchantIds: string[] = [];

async function verifyDatabase(): Promise<void> {
  const validatedUrl =
    await requireTestDatabase("ethio_commerce_test");

  if (process.env.DATABASE_URL !== validatedUrl) {
    throw new Error(
      "Prisma DATABASE_URL does not match validated test connection."
    );
  }

  const rows = await prisma.$queryRaw<
    Array<{ database_name: string }>
  >`SELECT current_database() AS database_name`;

  if (rows[0]?.database_name !== "ethio_commerce_test") {
    throw new Error(
      "Prisma is not connected to the approved isolated test database."
    );
  }
}

async function createFixture(suffix: string) {
  const merchant = await prisma.merchant.create({
    data: {
      name: `${PREFIX}-${suffix}`,
      currency: "ETB"
    }
  });

  merchantIds.push(merchant.id);

  const token = randomBytes(32).toString("base64url");

  const ownerEmail =
    `${PREFIX}-${suffix}@example.test`;

  const invitation =
    await prisma.merchantOwnerActivation.create({
      data: {
        merchantId: merchant.id,
        ownerEmail,
        ownerDisplayName: "Maintenance Test Owner",
        tokenHash: createHash("sha256")
          .update(token)
          .digest("hex"),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000)
      }
    });

  return {
    merchant,
    invitation,
    token,
    ownerEmail,
    input: {
      token,
      password: "SecureOwnerPassword123!"
    }
  };
}

async function cleanup(): Promise<void> {
  if (merchantIds.length === 0) {
    return;
  }

  await prisma.auditLog.deleteMany({
    where: {
      merchantId: { in: merchantIds }
    }
  });

  await prisma.merchantOwnerActivation.deleteMany({
    where: {
      merchantId: { in: merchantIds }
    }
  });

  await prisma.merchantUser.deleteMany({
    where: {
      merchantId: { in: merchantIds }
    }
  });

  await prisma.merchant.deleteMany({
    where: {
      id: { in: merchantIds }
    }
  });
}

beforeAll(async () => {
  await verifyDatabase();
});

afterAll(async () => {
  await cleanup();
});

describe("maintenance OWNER activation isolated PostgreSQL", () => {
  it("commits OWNER, invitation claim, and audit together", async () => {
    const fixture = await createFixture("success");

    const operation = createOwnerActivationOperation();

    const result = await operation(fixture.input);

    expect(result.status).toBe(200);

    const owner = await prisma.merchantUser.findUniqueOrThrow({
      where: { email: fixture.ownerEmail }
    });

    expect(owner.merchantId).toBe(fixture.merchant.id);
    expect(owner.role).toBe("OWNER");

    const invitation =
      await prisma.merchantOwnerActivation.findUniqueOrThrow({
        where: { id: fixture.invitation.id }
      });

    expect(invitation.consumedAt).not.toBeNull();

    const auditCount = await prisma.auditLog.count({
      where: {
        merchantId: fixture.merchant.id,
        actorUserId: owner.id,
        action: "MERCHANT_OWNER_ACTIVATED"
      }
    });

    expect(auditCount).toBe(1);
  });

  it("rejects reuse without creating a second OWNER", async () => {
    const fixture = await createFixture("reuse");

    const operation = createOwnerActivationOperation();

    const first = await operation(fixture.input);
    const second = await operation(fixture.input);

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);

    expect(
      await prisma.merchantUser.count({
        where: { merchantId: fixture.merchant.id }
      })
    ).toBe(1);

    expect(
      await prisma.auditLog.count({
        where: {
          merchantId: fixture.merchant.id,
          action: "MERCHANT_OWNER_ACTIVATED"
        }
      })
    ).toBe(1);
  });

  it("permits exactly one concurrent redemption", async () => {
    const fixture = await createFixture("concurrent");

    const operation = createOwnerActivationOperation();

    const results = await Promise.allSettled([
      operation(fixture.input),
      operation(fixture.input)
    ]);

    const successes = results.filter(
      result =>
        result.status === "fulfilled" &&
        result.value.status === 200
    );

    expect(successes).toHaveLength(1);

    const owners = await prisma.merchantUser.findMany({
      where: { merchantId: fixture.merchant.id }
    });

    expect(owners).toHaveLength(1);

    const audits = await prisma.auditLog.count({
      where: {
        merchantId: fixture.merchant.id,
        action: "MERCHANT_OWNER_ACTIVATED"
      }
    });

    expect(audits).toBe(1);

    const storedInvitation =
      await prisma.merchantOwnerActivation.findUniqueOrThrow({
        where: { id: fixture.invitation.id }
      });

    expect(storedInvitation.consumedAt).not.toBeNull();
  });

  it("rolls back all writes when the transaction fails before commit", async () => {
    const fixture = await createFixture("rollback");

    const database = {
      merchantOwnerActivation: prisma.merchantOwnerActivation,

      $transaction: (async (callback: any) =>
        prisma.$transaction(async tx => {
          await callback(tx);

          throw new Error(
            "Controlled pre-commit rollback"
          );
        })) as typeof prisma.$transaction
    };

    const operation = createOwnerActivationOperation({
      database
    });

    await expect(
      operation(fixture.input)
    ).rejects.toThrow("Controlled pre-commit rollback");

    expect(
      await prisma.merchantUser.count({
        where: { merchantId: fixture.merchant.id }
      })
    ).toBe(0);

    expect(
      await prisma.auditLog.count({
        where: { merchantId: fixture.merchant.id }
      })
    ).toBe(0);

    const invitation =
      await prisma.merchantOwnerActivation.findUniqueOrThrow({
        where: { id: fixture.invitation.id }
      });

    expect(invitation.consumedAt).toBeNull();
  });

  it("propagates an uncertain transaction result without retry", async () => {
    const fixture = await createFixture("uncertain");

    let transactionAttempts = 0;

    const database = {
      merchantOwnerActivation: prisma.merchantOwnerActivation,

      $transaction: (async () => {
        transactionAttempts++;

        throw new Error(
          "Transaction outcome uncertain"
        );
      }) as typeof prisma.$transaction
    };

    const operation = createOwnerActivationOperation({
      database
    });

    await expect(
      operation(fixture.input)
    ).rejects.toThrow("Transaction outcome uncertain");

    expect(transactionAttempts).toBe(1);
  });
});