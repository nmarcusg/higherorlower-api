-- AlterTable
ALTER TABLE "staff_members"
  ADD COLUMN "displayName" TEXT,
  ADD COLUMN "username" TEXT,
  ADD COLUMN "authProvider" TEXT;

-- CreateTable
CREATE TABLE "staff_invites" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "role" "StaffRole" NOT NULL,
  "provider" TEXT,
  "invitedBy" TEXT NOT NULL,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "claimedAt" TIMESTAMP(3),
  "claimedById" TEXT,
  "revokedAt" TIMESTAMP(3),

  CONSTRAINT "staff_invites_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "staff_invites_email_key" ON "staff_invites"("email");

-- CreateIndex
CREATE INDEX "staff_invites_email_revokedAt_claimedAt_idx" ON "staff_invites"("email", "revokedAt", "claimedAt");
