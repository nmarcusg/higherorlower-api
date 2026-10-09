-- CreateEnum
CREATE TYPE "PlaysetVisibility" AS ENUM ('PUBLIC', 'UNLISTED', 'PRIVATE');

-- CreateEnum
CREATE TYPE "PlaysetStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "GameMode" AS ENUM ('CLASSIC', 'TIME_ATTACK');

-- CreateEnum
CREATE TYPE "GameKind" AS ENUM ('SOLO', 'ROOM');

-- CreateEnum
CREATE TYPE "GameSessionStatus" AS ENUM ('RUNNING', 'FINALIZING', 'FINISHED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "GameResultStatus" AS ENUM ('FINALIZED', 'ABANDONED');

-- CreateTable
CREATE TABLE "playsets" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "metricName" TEXT NOT NULL,
    "metricUnit" TEXT NOT NULL,
    "visibility" "PlaysetVisibility" NOT NULL DEFAULT 'PUBLIC',
    "status" "PlaysetStatus" NOT NULL DEFAULT 'DRAFT',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "playsets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "playset_items" (
    "id" TEXT NOT NULL,
    "playsetId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" DECIMAL(30,6) NOT NULL,
    "displayValue" TEXT NOT NULL,
    "imageUrl" TEXT,
    "sourceLabel" TEXT NOT NULL,
    "sourceYear" INTEGER,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "playset_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "game_sessions" (
    "id" TEXT NOT NULL,
    "playsetId" TEXT NOT NULL,
    "mode" "GameMode" NOT NULL,
    "kind" "GameKind" NOT NULL DEFAULT 'SOLO',
    "status" "GameSessionStatus" NOT NULL DEFAULT 'RUNNING',
    "rulesVersion" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "hostActorId" TEXT NOT NULL,
    "hostTokenHash" TEXT NOT NULL,
    "credentialExpiresAt" TIMESTAMP(3) NOT NULL,
    "roomCode" TEXT,
    "settings" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "game_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "game_results" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "userId" TEXT,
    "nickname" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "credentialExpiresAt" TIMESTAMP(3) NOT NULL,
    "status" "GameResultStatus" NOT NULL,
    "score" INTEGER NOT NULL DEFAULT 0,
    "eliminated" BOOLEAN NOT NULL DEFAULT false,
    "finishedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "game_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "playsets_visibility_status_idx" ON "playsets"("visibility", "status");

-- CreateIndex
CREATE INDEX "playset_items_playsetId_idx" ON "playset_items"("playsetId");

-- CreateIndex
CREATE UNIQUE INDEX "game_sessions_roomCode_key" ON "game_sessions"("roomCode");

-- CreateIndex
CREATE INDEX "game_sessions_playsetId_idx" ON "game_sessions"("playsetId");

-- CreateIndex
CREATE INDEX "game_sessions_status_idx" ON "game_sessions"("status");

-- CreateIndex
CREATE INDEX "game_results_sessionId_idx" ON "game_results"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "game_results_sessionId_actorId_key" ON "game_results"("sessionId", "actorId");

-- AddForeignKey
ALTER TABLE "playset_items" ADD CONSTRAINT "playset_items_playsetId_fkey" FOREIGN KEY ("playsetId") REFERENCES "playsets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_sessions" ADD CONSTRAINT "game_sessions_playsetId_fkey" FOREIGN KEY ("playsetId") REFERENCES "playsets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "game_results" ADD CONSTRAINT "game_results_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "game_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
