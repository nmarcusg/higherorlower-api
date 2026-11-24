CREATE TABLE "creator_notifications" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "playsetId" TEXT,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "readAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "creator_notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "creator_notifications_userId_readAt_createdAt_idx" ON "creator_notifications"("userId", "readAt", "createdAt");
CREATE INDEX "creator_notifications_userId_createdAt_idx" ON "creator_notifications"("userId", "createdAt");
