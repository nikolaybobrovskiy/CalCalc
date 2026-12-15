-- Canonical CalCalc SQLite schema (exact SQL definitions matching production schema_fingerprint).
-- Kept byte-exact via .gitattributes (-text); do not reformat without re-verifying production DB.

CREATE TABLE "Users" (
    "Id" TEXT NOT NULL CONSTRAINT "PK_Users" PRIMARY KEY,
    "GoalFriKcal" TEXT NULL,
    "GoalMonKcal" TEXT NULL,
    "GoalSatKcal" TEXT NULL,
    "GoalStartDate" TEXT NULL,
    "GoalSunKcal" TEXT NULL,
    "GoalThuKcal" TEXT NULL,
    "GoalTueKcal" TEXT NULL,
    "GoalWedKcal" TEXT NULL,
    "IsAdmin" INTEGER NOT NULL,
    "IsEnabled" INTEGER NOT NULL,
    "NormalizedUsername" TEXT NOT NULL,
    "PasswordHash" TEXT NULL,
    "SecurityStamp" TEXT NOT NULL,
    "Username" TEXT NOT NULL
);
CREATE TABLE "SyncCounters" (
    "Id" INTEGER NOT NULL CONSTRAINT "PK_SyncCounters" PRIMARY KEY,
    "Value" INTEGER NOT NULL
);
CREATE TABLE "Manufacturers" (
    "Id" INTEGER NOT NULL CONSTRAINT "PK_Manufacturers" PRIMARY KEY AUTOINCREMENT,
    "Name" TEXT NOT NULL,
    "SearchName" TEXT NOT NULL,
    "IsArchived" INTEGER NOT NULL
, "ArrivedAt" TEXT NOT NULL DEFAULT '0001-01-01 00:00:00', "ChangeSeq" INTEGER NOT NULL DEFAULT 0, "EditedAt" TEXT NOT NULL DEFAULT '0001-01-01 00:00:00', "Uid" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000');
CREATE TABLE "Foods" (
    "Id" INTEGER NOT NULL CONSTRAINT "PK_Foods" PRIMARY KEY AUTOINCREMENT,
    "Basis" TEXT NOT NULL,
    "Carbs" TEXT NOT NULL,
    "CreatedAt" TEXT NOT NULL,
    "Fat" TEXT NOT NULL,
    "IsArchived" INTEGER NOT NULL,
    "Kcal" TEXT NOT NULL,
    "ManufacturerId" INTEGER NULL,
    "Name" TEXT NOT NULL,
    "Protein" TEXT NOT NULL,
    "SearchName" TEXT NOT NULL,
    "Source" TEXT NOT NULL,
    "StandardPortionGrams" TEXT NULL,
    "UpdatedAt" TEXT NOT NULL,
    "ArrivedAt" TEXT NOT NULL DEFAULT '0001-01-01 00:00:00', "ChangeSeq" INTEGER NOT NULL DEFAULT 0, "EditedAt" TEXT NOT NULL DEFAULT '0001-01-01 00:00:00', "Uid" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000', "Barcode" TEXT NULL,
    CONSTRAINT "FK_Foods_Manufacturers_ManufacturerId" FOREIGN KEY ("ManufacturerId") REFERENCES "Manufacturers" ("Id") ON DELETE RESTRICT
);
CREATE TABLE "Portions" (
    "Id" INTEGER NOT NULL CONSTRAINT "PK_Portions" PRIMARY KEY AUTOINCREMENT,
    "FoodId" INTEGER NOT NULL,
    "Name" TEXT NOT NULL,
    "Grams" TEXT NOT NULL, "Uid" TEXT NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
    CONSTRAINT "FK_Portions_Foods_FoodId" FOREIGN KEY ("FoodId") REFERENCES "Foods" ("Id") ON DELETE CASCADE
);
CREATE TABLE "FoodUserStates" (
    "UserId" TEXT NOT NULL,
    "FoodId" INTEGER NOT NULL,
    "IsFavorite" INTEGER NOT NULL,
    "FavoriteEditedAt" TEXT NOT NULL,
    "FavoriteArrivedAt" TEXT NOT NULL,
    "UseCount" INTEGER NOT NULL,
    "LastUsedAt" TEXT NULL,
    "ChangeSeq" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "PK_FoodUserStates" PRIMARY KEY ("UserId", "FoodId"),
    CONSTRAINT "FK_FoodUserStates_Foods_FoodId" FOREIGN KEY ("FoodId") REFERENCES "Foods" ("Id") ON DELETE CASCADE,
    CONSTRAINT "FK_FoodUserStates_Users_UserId" FOREIGN KEY ("UserId") REFERENCES "Users" ("Id") ON DELETE RESTRICT
);
CREATE TABLE "Entries" (
    "Id" TEXT NOT NULL CONSTRAINT "PK_Entries" PRIMARY KEY,
    "ArrivedAt" TEXT NOT NULL,
    "Carbs" TEXT NOT NULL,
    "CarbsPer100g" TEXT NULL,
    "CarbsPerPortion" TEXT NULL,
    "ChangeSeq" INTEGER NOT NULL DEFAULT 0,
    "Date" TEXT NOT NULL,
    "DeletedAt" TEXT NULL,
    "EditedAt" TEXT NOT NULL,
    "Fat" TEXT NOT NULL,
    "FatPer100g" TEXT NULL,
    "FatPerPortion" TEXT NULL,
    "FoodId" INTEGER NULL,
    "FoodName" TEXT NOT NULL,
    "Grams" TEXT NULL,
    "Kcal" TEXT NOT NULL,
    "KcalPer100g" TEXT NULL,
    "KcalPerPortion" TEXT NULL,
    "Kind" TEXT NOT NULL DEFAULT 'Food',
    "LoggedAt" TEXT NOT NULL,
    "Note" TEXT NULL,
    "PortionFraction" TEXT NULL,
    "Protein" TEXT NOT NULL,
    "ProteinPer100g" TEXT NULL,
    "ProteinPerPortion" TEXT NULL,
    "UserId" TEXT NOT NULL DEFAULT '4CA1CA1C-0000-4000-8000-000000000001',
    CONSTRAINT "FK_Entries_Foods_FoodId" FOREIGN KEY ("FoodId") REFERENCES "Foods" ("Id") ON DELETE RESTRICT,
    CONSTRAINT "FK_Entries_Users_UserId" FOREIGN KEY ("UserId") REFERENCES "Users" ("Id") ON DELETE RESTRICT
);
CREATE TABLE "SyncOps" (
    "UserId" TEXT NOT NULL DEFAULT '4CA1CA1C-0000-4000-8000-000000000001',
    "OpId" TEXT NOT NULL,
    "ArrivedAt" TEXT NOT NULL,
    "Result" TEXT NOT NULL,
    CONSTRAINT "PK_SyncOps" PRIMARY KEY ("UserId", "OpId"),
    CONSTRAINT "FK_SyncOps_Users_UserId" FOREIGN KEY ("UserId") REFERENCES "Users" ("Id") ON DELETE RESTRICT
);

CREATE INDEX "IX_Entries_ChangeSeq" ON "Entries" ("ChangeSeq");
CREATE INDEX "IX_Entries_Date" ON "Entries" ("Date");
CREATE INDEX "IX_Entries_FoodId" ON "Entries" ("FoodId");
CREATE INDEX "IX_Entries_UserId" ON "Entries" ("UserId");
CREATE INDEX "IX_FoodUserStates_ChangeSeq" ON "FoodUserStates" ("ChangeSeq");
CREATE INDEX "IX_FoodUserStates_FoodId" ON "FoodUserStates" ("FoodId");
CREATE UNIQUE INDEX "IX_Foods_Barcode" ON "Foods" ("Barcode") WHERE "Barcode" IS NOT NULL AND "IsArchived" = 0;
CREATE INDEX "IX_Foods_ChangeSeq" ON "Foods" ("ChangeSeq");
CREATE INDEX "IX_Foods_ManufacturerId" ON "Foods" ("ManufacturerId");
CREATE INDEX "IX_Foods_SearchName" ON "Foods" ("SearchName");
CREATE UNIQUE INDEX "IX_Foods_Uid" ON "Foods" ("Uid");
CREATE INDEX "IX_Manufacturers_ChangeSeq" ON "Manufacturers" ("ChangeSeq");
CREATE UNIQUE INDEX "IX_Manufacturers_SearchName" ON "Manufacturers" ("SearchName");
CREATE UNIQUE INDEX "IX_Manufacturers_Uid" ON "Manufacturers" ("Uid");
CREATE INDEX "IX_Portions_FoodId" ON "Portions" ("FoodId");
CREATE UNIQUE INDEX "IX_Portions_Uid" ON "Portions" ("Uid");
CREATE UNIQUE INDEX "IX_Users_NormalizedUsername" ON "Users" ("NormalizedUsername");

CREATE TRIGGER "Entries_ChangeSeq_Insert" AFTER INSERT ON "Entries"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Entries" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "Entries_ChangeSeq_Update" AFTER UPDATE ON "Entries"
WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Entries" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "FoodUserStates_ChangeSeq_Insert" AFTER INSERT ON "FoodUserStates"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "FoodUserStates" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "UserId" = NEW."UserId" AND "FoodId" = NEW."FoodId";
END;
CREATE TRIGGER "FoodUserStates_ChangeSeq_Update" AFTER UPDATE ON "FoodUserStates"
WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "FoodUserStates" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "UserId" = NEW."UserId" AND "FoodId" = NEW."FoodId";
END;
CREATE TRIGGER "Foods_ChangeSeq_Insert" AFTER INSERT ON "Foods"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Foods" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "Foods_ChangeSeq_Update" AFTER UPDATE ON "Foods"
WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Foods" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "Manufacturers_ChangeSeq_Insert" AFTER INSERT ON "Manufacturers"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Manufacturers" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "Manufacturers_ChangeSeq_Update" AFTER UPDATE ON "Manufacturers"
WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
BEGIN
UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
UPDATE "Manufacturers" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
END;
CREATE TRIGGER "Portions_Food_Delete" AFTER DELETE ON "Portions"
BEGIN
UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" = OLD."FoodId";
END;
CREATE TRIGGER "Portions_Food_Insert" AFTER INSERT ON "Portions"
BEGIN
UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" = NEW."FoodId";
END;
CREATE TRIGGER "Portions_Food_Update" AFTER UPDATE ON "Portions"
BEGIN
UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" IN (NEW."FoodId", OLD."FoodId");
END;
