import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  createOwnerActivationOperation
} from "../src/services/api-maintenance-owner-activation-operation.js";

const validInput = {
  token: "test-activation-token",
  password: "secure-password"
};

const invitation = {
  id: "invitation-1",
  merchantId: "merchant-1",
  ownerEmail: " OWNER@EXAMPLE.COM ",
  ownerDisplayName: "Merchant Owner",
  consumedAt: null as Date | null,
  expiresAt: new Date("2030-01-01T00:00:00.000Z")
};

const fixedNow = new Date("2026-11-20T00:00:00.000Z");

function fixture(options: {
  invitation?: typeof invitation | null;
  claimCount?: number;
  auditFailure?: boolean;
  transactionFailure?: Error;
  hashFailure?: Error;
} = {}) {
  const findUnique = vi.fn(async () =>
    options.invitation === undefined
      ? { ...invitation }
      : options.invitation
  );

  const updateMany = vi.fn(async () => ({
    count: options.claimCount ?? 1
  }));

  const createOwner = vi.fn(async () => ({
    id: "owner-1"
  }));

  const createAudit = vi.fn(async () => {
    if (options.auditFailure) {
      throw new Error("Audit insertion failed");
    }

    return { id: "audit-1" };
  });

  const transaction = vi.fn(
    async (callback: (tx: unknown) => Promise<unknown>) => {
      if (options.transactionFailure) {
        throw options.transactionFailure;
      }

      return callback({
        merchantOwnerActivation: {
          updateMany
        },
        merchantUser: {
          create: createOwner
        },
        auditLog: {
          create: createAudit
        }
      });
    }
  );

  const hash = vi.fn(async () => {
    if (options.hashFailure) {
      throw options.hashFailure;
    }

    return "hashed-password";
  });

  const database = {
    merchantOwnerActivation: {
      findUnique
    },
    $transaction: transaction
  };

  const operation = createOwnerActivationOperation({
    // The mock supplies only the methods this operation uses.
    database: database as unknown as
      NonNullable<
        Parameters<
          typeof createOwnerActivationOperation
        >[0]
      >["database"],
    hash,
    now: () => fixedNow
  });

  return {
    operation,
    findUnique,
    updateMany,
    createOwner,
    createAudit,
    transaction,
    hash
  };
}

describe("maintenance OWNER activation Prisma operation", () => {
  it("claims invitation, creates OWNER, and audits in one transaction", async () => {
    const setup = fixture();

    const result = await setup.operation(validInput);

    expect(result).toEqual({
      status: 200,
      body: {
        message: "Merchant owner activated successfully"
      }
    });

    expect(setup.findUnique).toHaveBeenCalledWith({
      where: {
        tokenHash: createHash("sha256")
          .update(validInput.token)
          .digest("hex")
      }
    });

    expect(setup.hash).toHaveBeenCalledWith(
      validInput.password
    );

    expect(setup.transaction).toHaveBeenCalledTimes(1);

    expect(setup.updateMany).toHaveBeenCalledWith({
      where: {
        id: invitation.id,
        consumedAt: null,
        expiresAt: { gt: fixedNow }
      },
      data: {
        consumedAt: fixedNow
      }
    });

    expect(setup.createOwner).toHaveBeenCalledWith({
      data: {
        merchantId: invitation.merchantId,
        email: "owner@example.com",
        displayName: invitation.ownerDisplayName,
        passwordHash: "hashed-password",
        role: "OWNER"
      }
    });

    expect(setup.createAudit).toHaveBeenCalledWith({
      data: {
        merchantId: invitation.merchantId,
        actorUserId: "owner-1",
        action: "MERCHANT_OWNER_ACTIVATED",
        entityType: "MERCHANT_USER",
        entityId: "owner-1"
      }
    });
  });

  it("rejects a nonexistent invitation before hashing or transaction", async () => {
    const setup = fixture({ invitation: null });

    const result = await setup.operation(validInput);

    expect(result).toEqual({
      status: 400,
      body: {
        error: "Invalid or expired activation invitation"
      }
    });

    expect(setup.hash).not.toHaveBeenCalled();
    expect(setup.transaction).not.toHaveBeenCalled();
  });

  it("rejects an expired invitation", async () => {
    const setup = fixture({
      invitation: {
        ...invitation,
        expiresAt: fixedNow
      }
    });

    const result = await setup.operation(validInput);

    expect(result.status).toBe(400);
    expect(setup.transaction).not.toHaveBeenCalled();
  });

  it("rejects an already consumed invitation", async () => {
    const setup = fixture({
      invitation: {
        ...invitation,
        consumedAt: new Date("2026-11-19T00:00:00.000Z")
      }
    });

    const result = await setup.operation(validInput);

    expect(result.status).toBe(400);
    expect(setup.transaction).not.toHaveBeenCalled();
  });

  it("rejects a lost single-use claim without creating OWNER", async () => {
    const setup = fixture({ claimCount: 0 });

    const result = await setup.operation(validInput);

    expect(result).toEqual({
      status: 400,
      body: {
        error: "Invalid or expired activation invitation"
      }
    });

    expect(setup.updateMany).toHaveBeenCalledTimes(1);
    expect(setup.createOwner).not.toHaveBeenCalled();
    expect(setup.createAudit).not.toHaveBeenCalled();
  });

  it("propagates audit failure without reporting activation success", async () => {
    const setup = fixture({ auditFailure: true });

    await expect(
      setup.operation(validInput)
    ).rejects.toThrow("Audit insertion failed");

    expect(setup.transaction).toHaveBeenCalledTimes(1);
    expect(setup.createOwner).toHaveBeenCalledTimes(1);
    expect(setup.createAudit).toHaveBeenCalledTimes(1);
  });

  it("propagates an ambiguous transaction failure", async () => {
    const failure = new Error(
      "Transaction commit acknowledgement lost"
    );

    const setup = fixture({
      transactionFailure: failure
    });

    await expect(
      setup.operation(validInput)
    ).rejects.toBe(failure);

    expect(setup.transaction).toHaveBeenCalledTimes(1);
  });

  it("does not retry a failed transaction automatically", async () => {
    const setup = fixture({
      transactionFailure: new Error("Connection lost")
    });

    await expect(
      setup.operation(validInput)
    ).rejects.toThrow("Connection lost");

    expect(setup.transaction).toHaveBeenCalledTimes(1);
    expect(setup.createOwner).not.toHaveBeenCalled();
  });

  it("does not start a transaction when password hashing fails", async () => {
    const setup = fixture({
      hashFailure: new Error("Hashing failed")
    });

    await expect(
      setup.operation(validInput)
    ).rejects.toThrow("Hashing failed");

    expect(setup.transaction).not.toHaveBeenCalled();
  });
});