-- CreateEnum
CREATE TYPE "StaffRole" AS ENUM ('MODERATOR', 'ADMIN');

-- CreateEnum
CREATE TYPE "CreatorTier" AS ENUM ('FREE', 'PRO');

-- CreateEnum
CREATE TYPE "ModerationState" AS ENUM ('UNREVIEWED', 'APPROVED', 'HIDDEN', 'REMOVED');

-- CreateEnum
CREATE TYPE "ReportReason" AS ENUM ('OFFENSIVE', 'SEXUAL', 'SPAM', 'MISLEADING', 'COPYRIGHT', 'OTHER');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('OPEN', 'RESOLVED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "CreatorRestrictionType" AS ENUM ('PUBLISH_BAN', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "PaymentProvider" AS ENUM ('XENDIT', 'KOFI', 'ADMIN_GRANT');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'COMPLETED', 'UNMATCHED', 'FAILED', 'REFUNDED');

-- AlterTable: playsets
ALTER TABLE "playsets"
  ADD COLUMN "moderationState" "ModerationState" NOT NULL DEFAULT 'UNREVIEWED',
  ADD COLUMN "moderationReason" TEXT,
  ADD COLUMN "moderatedAt" TIMESTAMP(3),
  ADD COLUMN "moderatedBy" TEXT,
  ADD COLUMN "publishedAt" TIMESTAMP(3),
  ADD COLUMN "autoFlags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "playsets"
SET "moderationState" = 'APPROVED',
    "publishedAt" = COALESCE("publishedAt", "createdAt")
WHERE "id" LIKE 'system-%';

-- AlterTable: playset_items
ALTER TABLE "playset_items"
  ADD COLUMN "mediaId" TEXT;

-- CreateTable: staff_members
CREATE TABLE "staff_members" (
    "userId" TEXT NOT NULL,
    "role" "StaffRole" NOT NULL,
    "email" TEXT,
    "grantedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "staff_members_pkey" PRIMARY KEY ("userId")
);

-- CreateTable: creator_profiles
CREATE TABLE "creator_profiles" (
    "userId" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "email" TEXT,
    "authProvider" TEXT NOT NULL,
    "tier" "CreatorTier" NOT NULL DEFAULT 'FREE',
    "maxPlaysets" INTEGER NOT NULL DEFAULT 3,
    "maxItemsPerSet" INTEGER NOT NULL DEFAULT 50,
    "proUnlockedAt" TIMESTAMP(3),
    "kofiClaimCode" TEXT NOT NULL,
    "signupIpHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creator_profiles_pkey" PRIMARY KEY ("userId")
);

-- CreateTable: creator_devices
CREATE TABLE "creator_devices" (
    "userId" TEXT NOT NULL,
    "deviceHash" TEXT NOT NULL,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creator_devices_pkey" PRIMARY KEY ("userId","deviceHash")
);

-- CreateTable: uploaded_media
CREATE TABLE "uploaded_media" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "publicUrl" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "uploaded_media_pkey" PRIMARY KEY ("id")
);

-- CreateTable: blocked_media_hashes
CREATE TABLE "blocked_media_hashes" (
    "sha256" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "blockedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "blocked_media_hashes_pkey" PRIMARY KEY ("sha256")
);

-- CreateTable: playset_reports
CREATE TABLE "playset_reports" (
    "id" TEXT NOT NULL,
    "playsetId" TEXT NOT NULL,
    "reporterKey" TEXT NOT NULL,
    "reason" "ReportReason" NOT NULL,
    "details" TEXT,
    "status" "ReportStatus" NOT NULL DEFAULT 'OPEN',
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolutionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "playset_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable: creator_restrictions
CREATE TABLE "creator_restrictions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "CreatorRestrictionType" NOT NULL,
    "reason" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "liftedAt" TIMESTAMP(3),
    "liftedBy" TEXT,

    CONSTRAINT "creator_restrictions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: admin_audit_log
CREATE TABLE "admin_audit_log" (
    "id" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "actorRole" "StaffRole" NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "reason" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable: daily_visitors
CREATE TABLE "daily_visitors" (
    "day" DATE NOT NULL,
    "visitorHash" TEXT NOT NULL,
    "isCreator" BOOLEAN NOT NULL DEFAULT false,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_visitors_pkey" PRIMARY KEY ("day","visitorHash")
);

-- CreateTable: daily_metrics
CREATE TABLE "daily_metrics" (
    "day" DATE NOT NULL,
    "metric" TEXT NOT NULL,
    "dimension" TEXT NOT NULL DEFAULT '',
    "value" DOUBLE PRECISION NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "daily_metrics_pkey" PRIMARY KEY ("day","metric","dimension")
);

-- CreateTable: payments
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "provider" "PaymentProvider" NOT NULL,
    "providerRef" TEXT NOT NULL,
    "status" "PaymentStatus" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "payerEmail" TEXT,
    "rawMeta" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable: app_settings
CREATE TABLE "app_settings" (
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updatedBy" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "app_settings_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE INDEX "playsets_moderationState_status_visibility_idx" ON "playsets"("moderationState", "status", "visibility");

-- CreateIndex
CREATE INDEX "playset_items_mediaId_idx" ON "playset_items"("mediaId");

-- CreateIndex
CREATE INDEX "game_sessions_createdAt_idx" ON "game_sessions"("createdAt");

-- CreateIndex
CREATE INDEX "game_sessions_finishedAt_idx" ON "game_sessions"("finishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "creator_profiles_handle_key" ON "creator_profiles"("handle");

-- CreateIndex
CREATE UNIQUE INDEX "creator_profiles_kofiClaimCode_key" ON "creator_profiles"("kofiClaimCode");

-- CreateIndex
CREATE INDEX "creator_profiles_email_idx" ON "creator_profiles"("email");

-- CreateIndex
CREATE INDEX "creator_profiles_signupIpHash_idx" ON "creator_profiles"("signupIpHash");

-- CreateIndex
CREATE INDEX "creator_devices_deviceHash_idx" ON "creator_devices"("deviceHash");

-- CreateIndex
CREATE UNIQUE INDEX "uploaded_media_storagePath_key" ON "uploaded_media"("storagePath");

-- CreateIndex
CREATE INDEX "uploaded_media_creatorId_idx" ON "uploaded_media"("creatorId");

-- CreateIndex
CREATE INDEX "uploaded_media_sha256_idx" ON "uploaded_media"("sha256");

-- CreateIndex
CREATE INDEX "playset_reports_status_createdAt_idx" ON "playset_reports"("status", "createdAt");

-- CreateIndex
CREATE INDEX "playset_reports_playsetId_status_idx" ON "playset_reports"("playsetId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "playset_reports_playsetId_reporterKey_key" ON "playset_reports"("playsetId", "reporterKey");

-- CreateIndex
CREATE INDEX "creator_restrictions_userId_type_liftedAt_idx" ON "creator_restrictions"("userId", "type", "liftedAt");

-- CreateIndex
CREATE INDEX "admin_audit_log_createdAt_idx" ON "admin_audit_log"("createdAt");

-- CreateIndex
CREATE INDEX "admin_audit_log_targetType_targetId_idx" ON "admin_audit_log"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "admin_audit_log_actorUserId_createdAt_idx" ON "admin_audit_log"("actorUserId", "createdAt");

-- CreateIndex
CREATE INDEX "daily_visitors_day_isCreator_idx" ON "daily_visitors"("day", "isCreator");

-- CreateIndex
CREATE INDEX "daily_metrics_metric_day_idx" ON "daily_metrics"("metric", "day");

-- CreateIndex
CREATE INDEX "payments_userId_idx" ON "payments"("userId");

-- CreateIndex
CREATE INDEX "payments_status_createdAt_idx" ON "payments"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "payments_provider_providerRef_key" ON "payments"("provider", "providerRef");

-- AddForeignKey
ALTER TABLE "playset_items" ADD CONSTRAINT "playset_items_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "uploaded_media"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "playset_reports" ADD CONSTRAINT "playset_reports_playsetId_fkey" FOREIGN KEY ("playsetId") REFERENCES "playsets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
