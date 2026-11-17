-- AlterEnum
ALTER TYPE "GameMode" ADD VALUE 'PVP_SPEED';

-- AlterEnum
ALTER TYPE "GameSessionStatus" ADD VALUE 'LOBBY';

-- AlterTable
ALTER TABLE "game_sessions" ADD COLUMN     "startedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "game_results_tokenHash_idx" ON "game_results"("tokenHash");
