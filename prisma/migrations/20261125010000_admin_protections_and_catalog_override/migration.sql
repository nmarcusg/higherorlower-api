ALTER TABLE "categories" ADD COLUMN "allowStaleOverride" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "staff_members" ADD COLUMN "protected" BOOLEAN NOT NULL DEFAULT false;
