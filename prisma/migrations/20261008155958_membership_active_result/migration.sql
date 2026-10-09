-- AlterEnum
ALTER TYPE "GameResultStatus" ADD VALUE 'ACTIVE';

-- AlterTable
ALTER TABLE "game_results" ALTER COLUMN "finishedAt" DROP NOT NULL;
