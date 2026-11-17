-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "GameMode" ADD VALUE 'PVP_SCORE_RACE';
ALTER TYPE "GameMode" ADD VALUE 'PVP_SPEED_STREAK';
ALTER TYPE "GameMode" ADD VALUE 'PVP_SPEED_HP';

-- AlterTable
ALTER TABLE "game_results" ADD COLUMN     "eliminationReason" TEXT,
ADD COLUMN     "finalHp" INTEGER,
ADD COLUMN     "maxStreak" INTEGER NOT NULL DEFAULT 0;
