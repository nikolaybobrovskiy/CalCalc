using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class PerUserFoodState : Migration
    {
        // The id of the fixed legacy owner (AppUser.LegacyOwnerId), as EF writes a Guid in SQLite.
        private const string LegacyOwner = "4CA1CA1C-0000-4000-8000-000000000001";

        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "FoodUserStates",
                columns: table => new
                {
                    UserId = table.Column<Guid>(type: "TEXT", nullable: false),
                    FoodId = table.Column<int>(type: "INTEGER", nullable: false),
                    IsFavorite = table.Column<bool>(type: "INTEGER", nullable: false),
                    FavoriteEditedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    FavoriteArrivedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UseCount = table.Column<int>(type: "INTEGER", nullable: false),
                    LastUsedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    ChangeSeq = table.Column<long>(type: "INTEGER", nullable: false, defaultValue: 0L)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_FoodUserStates", x => new { x.UserId, x.FoodId });
                    table.ForeignKey(
                        name: "FK_FoodUserStates_Foods_FoodId",
                        column: x => x.FoodId,
                        principalTable: "Foods",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                    table.ForeignKey(
                        name: "FK_FoodUserStates_Users_UserId",
                        column: x => x.UserId,
                        principalTable: "Users",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateIndex(
                name: "IX_FoodUserStates_ChangeSeq",
                table: "FoodUserStates",
                column: "ChangeSeq");

            migrationBuilder.CreateIndex(
                name: "IX_FoodUserStates_FoodId",
                table: "FoodUserStates",
                column: "FoodId");

            // The favourites and counters that were shared go to the fixed legacy owner only, as the
            // entries did; every other account starts with no favourites and no usage. The copy is not a
            // change: it runs before the triggers exist and takes no change numbers, because the devices
            // of the owner already hold exactly these values (the food rows carried them). Foods that
            // were never a favourite and never used get no row.
            migrationBuilder.Sql($"""
                INSERT INTO "FoodUserStates" ("UserId", "FoodId", "IsFavorite", "FavoriteEditedAt", "FavoriteArrivedAt", "UseCount", "LastUsedAt", "ChangeSeq")
                SELECT '{LegacyOwner}', "Id", "IsFavorite", "EditedAt", "ArrivedAt", "UseCount", "LastUsedAt", 0
                FROM "Foods"
                WHERE "IsFavorite" <> 0 OR "UseCount" <> 0 OR "LastUsedAt" IS NOT NULL
                ORDER BY "Id";
                """);

            CreateStateTriggers(migrationBuilder);

            // SQLite drops the columns in place (3.35+). EF's DropColumn rebuilds the whole table
            // instead, which breaks the Portions triggers that name Foods and loses the Foods triggers.
            migrationBuilder.Sql("ALTER TABLE \"Foods\" DROP COLUMN \"IsFavorite\";");
            migrationBuilder.Sql("ALTER TABLE \"Foods\" DROP COLUMN \"LastUsedAt\";");
            migrationBuilder.Sql("ALTER TABLE \"Foods\" DROP COLUMN \"UseCount\";");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<bool>(
                name: "IsFavorite",
                table: "Foods",
                type: "INTEGER",
                nullable: false,
                defaultValue: false);

            migrationBuilder.AddColumn<DateTime>(
                name: "LastUsedAt",
                table: "Foods",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "UseCount",
                table: "Foods",
                type: "INTEGER",
                nullable: false,
                defaultValue: 0);

            // Back to one shared value: the legacy owner's, the only one the up-migration kept as shared.
            migrationBuilder.Sql($"""
                UPDATE "Foods" SET
                    "IsFavorite" = (SELECT s."IsFavorite" FROM "FoodUserStates" s WHERE s."FoodId" = "Foods"."Id" AND s."UserId" = '{LegacyOwner}'),
                    "UseCount" = (SELECT s."UseCount" FROM "FoodUserStates" s WHERE s."FoodId" = "Foods"."Id" AND s."UserId" = '{LegacyOwner}'),
                    "LastUsedAt" = (SELECT s."LastUsedAt" FROM "FoodUserStates" s WHERE s."FoodId" = "Foods"."Id" AND s."UserId" = '{LegacyOwner}')
                WHERE EXISTS (SELECT 1 FROM "FoodUserStates" s WHERE s."FoodId" = "Foods"."Id" AND s."UserId" = '{LegacyOwner}');
                """);

            migrationBuilder.DropTable(
                name: "FoodUserStates");
        }

        private static void CreateStateTriggers(MigrationBuilder migrationBuilder)
        {
            const string Next = """
                UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
                UPDATE "FoodUserStates" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "UserId" = NEW."UserId" AND "FoodId" = NEW."FoodId";
                """;
            migrationBuilder.Sql($"""
                CREATE TRIGGER "FoodUserStates_ChangeSeq_Insert" AFTER INSERT ON "FoodUserStates"
                BEGIN
                {Next}
                END;
                """);
            migrationBuilder.Sql($"""
                CREATE TRIGGER "FoodUserStates_ChangeSeq_Update" AFTER UPDATE ON "FoodUserStates"
                WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
                BEGIN
                {Next}
                END;
                """);
        }
    }
}
