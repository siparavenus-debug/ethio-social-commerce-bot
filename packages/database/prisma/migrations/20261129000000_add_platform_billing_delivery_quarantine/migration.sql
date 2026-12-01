BEGIN;
CREATE TABLE "public"."PlatformBillingDeliveryQuarantine" (
    "deliveryId" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PlatformBillingDeliveryQuarantine_pkey" PRIMARY KEY ("deliveryId")
);
CREATE UNIQUE INDEX "PlatformBillingDeliveryQuarantine_deliveryId_merchantId_key"
ON "public"."PlatformBillingDeliveryQuarantine" ("deliveryId", "merchantId");
CREATE INDEX "PlatformBillingDeliveryQuarantine_merchantId_idx"
ON "public"."PlatformBillingDeliveryQuarantine" ("merchantId");
ALTER TABLE "public"."PlatformBillingDeliveryQuarantine"
ADD CONSTRAINT "PlatformBillingDeliveryQuarantine_deliveryId_merchantId_fkey"
FOREIGN KEY ("deliveryId", "merchantId") REFERENCES "public"."PlatformBillingNotificationDelivery" ("id", "merchantId") ON DELETE RESTRICT ON UPDATE CASCADE;
COMMIT;
