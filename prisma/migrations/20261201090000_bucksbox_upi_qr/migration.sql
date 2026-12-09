-- CreateEnum
CREATE TYPE "public"."UpiTxnStatus" AS ENUM ('PENDING', 'SUCCESS', 'FAILED', 'EXPIRED', 'CANCELLED', 'REVIEW');

-- CreateTable
CREATE TABLE "public"."UpiGatewayConfig" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "branchId" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'BUCKSBOX',
    "environment" TEXT NOT NULL DEFAULT 'staging',
    "clientId" TEXT NOT NULL,
    "keySecret" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpiGatewayConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."UpiTransaction" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "branchId" TEXT,
    "amount" DOUBLE PRECISION NOT NULL,
    "gatewayOrderId" TEXT NOT NULL,
    "transId" TEXT,
    "status" "public"."UpiTxnStatus" NOT NULL DEFAULT 'PENDING',
    "message" TEXT,
    "rrn" TEXT,
    "payerVpa" TEXT,
    "rawResponse" TEXT,
    "createdById" TEXT,
    "invoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UpiTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "UpiGatewayConfig_companyId_branchId_key" ON "public"."UpiGatewayConfig"("companyId", "branchId");

-- CreateIndex
CREATE UNIQUE INDEX "UpiTransaction_gatewayOrderId_key" ON "public"."UpiTransaction"("gatewayOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "UpiTransaction_transId_key" ON "public"."UpiTransaction"("transId");

-- CreateIndex
CREATE UNIQUE INDEX "UpiTransaction_invoiceId_key" ON "public"."UpiTransaction"("invoiceId");

-- CreateIndex
CREATE INDEX "UpiTransaction_companyId_status_idx" ON "public"."UpiTransaction"("companyId", "status");

-- AddForeignKey
ALTER TABLE "public"."UpiGatewayConfig" ADD CONSTRAINT "UpiGatewayConfig_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "public"."Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."UpiGatewayConfig" ADD CONSTRAINT "UpiGatewayConfig_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "public"."Branch"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."UpiTransaction" ADD CONSTRAINT "UpiTransaction_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "public"."Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."UpiTransaction" ADD CONSTRAINT "UpiTransaction_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "public"."Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."UpiTransaction" ADD CONSTRAINT "UpiTransaction_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "public"."Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

