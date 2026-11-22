CREATE TYPE "GameParticipantRole" AS ENUM ('PLAYER', 'SPECTATOR');

ALTER TABLE "game_results"
  ADD COLUMN "role" "GameParticipantRole" NOT NULL DEFAULT 'PLAYER',
  ADD COLUMN "disconnectCount" INTEGER NOT NULL DEFAULT 0;
