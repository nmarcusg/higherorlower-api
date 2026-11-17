-- CreateEnum
CREATE TYPE "CategoryDomain" AS ENUM ('MOVIE_SERIES', 'GAMING', 'SOCIAL_MEDIA', 'MUSIC');

-- CreateEnum
CREATE TYPE "CategoryValueKind" AS ENUM ('RATING', 'COUNT', 'CURRENCY', 'CHRONOLOGY');

-- CreateEnum
CREATE TYPE "CatalogRefreshStatus" AS ENUM ('NEVER', 'SUCCEEDED', 'FAILED');

-- CreateTable
CREATE TABLE "categories" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "domain" "CategoryDomain" NOT NULL,
    "valueKind" "CategoryValueKind" NOT NULL,
    "metricName" TEXT NOT NULL,
    "metricUnit" TEXT NOT NULL,
    "providerKey" TEXT NOT NULL,
    "providerMetric" TEXT NOT NULL,
    "providerUrl" TEXT,
    "provenanceLabel" TEXT NOT NULL,
    "playsetId" TEXT,
    "lastRefreshedAt" TIMESTAMP(3),
    "lastRefreshStatus" "CatalogRefreshStatus" NOT NULL DEFAULT 'NEVER',
    "lastRefreshError" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "categories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "categories_playsetId_key" ON "categories"("playsetId");

-- CreateIndex
CREATE INDEX "categories_sortOrder_idx" ON "categories"("sortOrder");
