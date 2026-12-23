-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "initialWordsDebited" INTEGER,
ADD COLUMN     "initialWordsMonth" INTEGER,
ADD COLUMN     "initialWordsRemaining" INTEGER;

-- CreateTable
CREATE TABLE "WorkspaceOffer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "plan" "Plan" NOT NULL,
    "livemode" BOOLEAN NOT NULL DEFAULT false,
    "firstYearCents" INTEGER NOT NULL,
    "renewalCents" INTEGER NOT NULL,
    "extraWords" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "stripeCustomerId" TEXT,
    "annualPriceId" TEXT,
    "setupPriceId" TEXT,
    "promotionId" TEXT,
    "sessionId" TEXT,
    "redeemedSubscriptionId" TEXT,
    "redeemedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiredAt" TIMESTAMP(3),
    "syncRevision" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WorkspaceOffer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceOffer_organizationId_key" ON "WorkspaceOffer"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceOffer_stripeCustomerId_key" ON "WorkspaceOffer"("stripeCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceOffer_sessionId_key" ON "WorkspaceOffer"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceOffer_redeemedSubscriptionId_key" ON "WorkspaceOffer"("redeemedSubscriptionId");

-- AddForeignKey
ALTER TABLE "WorkspaceOffer" ADD CONSTRAINT "WorkspaceOffer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
