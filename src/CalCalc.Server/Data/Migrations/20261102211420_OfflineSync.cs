using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class OfflineSync : Migration
    {
        private static readonly string[] SyncCounterColumns = ["Id", "Value"];

        private static readonly string[] ChangeSeqTables = ["Foods", "Manufacturers", "Entries"];

        private static readonly string[] Triggers =
        [
            "Foods_ChangeSeq_Insert", "Foods_ChangeSeq_Update", "Manufacturers_ChangeSeq_Insert",
            "Manufacturers_ChangeSeq_Update", "Entries_ChangeSeq_Insert", "Entries_ChangeSeq_Update",
            "Portions_Food_Insert", "Portions_Food_Update", "Portions_Food_Delete",
        ];

        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<Guid>(
                name: "Uid",
                table: "Portions",
                type: "TEXT",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"));

            migrationBuilder.AddColumn<DateTime>(
                name: "ArrivedAt",
                table: "Manufacturers",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<long>(
                name: "ChangeSeq",
                table: "Manufacturers",
                type: "INTEGER",
                nullable: false,
                defaultValue: 0L);

            migrationBuilder.AddColumn<DateTime>(
                name: "EditedAt",
                table: "Manufacturers",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<Guid>(
                name: "Uid",
                table: "Manufacturers",
                type: "TEXT",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"));

            migrationBuilder.AddColumn<DateTime>(
                name: "ArrivedAt",
                table: "Foods",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<long>(
                name: "ChangeSeq",
                table: "Foods",
                type: "INTEGER",
                nullable: false,
                defaultValue: 0L);

            migrationBuilder.AddColumn<DateTime>(
                name: "EditedAt",
                table: "Foods",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<Guid>(
                name: "Uid",
                table: "Foods",
                type: "TEXT",
                nullable: false,
                defaultValue: new Guid("00000000-0000-0000-0000-000000000000"));

            migrationBuilder.AddColumn<DateTime>(
                name: "ArrivedAt",
                table: "Entries",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.AddColumn<long>(
                name: "ChangeSeq",
                table: "Entries",
                type: "INTEGER",
                nullable: false,
                defaultValue: 0L);

            migrationBuilder.AddColumn<DateTime>(
                name: "DeletedAt",
                table: "Entries",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<DateTime>(
                name: "EditedAt",
                table: "Entries",
                type: "TEXT",
                nullable: false,
                defaultValue: new DateTime(1, 1, 1, 0, 0, 0, 0, DateTimeKind.Unspecified));

            migrationBuilder.CreateTable(
                name: "SyncCounters",
                columns: table => new
                {
                    Id = table.Column<int>(type: "INTEGER", nullable: false),
                    Value = table.Column<long>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_SyncCounters", x => x.Id);
                });

            migrationBuilder.CreateTable(
                name: "SyncOps",
                columns: table => new
                {
                    OpId = table.Column<Guid>(type: "TEXT", nullable: false),
                    ArrivedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    Result = table.Column<string>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_SyncOps", x => x.OpId);
                });

            migrationBuilder.InsertData(
                table: "SyncCounters",
                columns: SyncCounterColumns,
                values: new object[] { 1, 0L });

            // Existing rows: a random version 4 GUID each, in the upper-case text form EF uses for
            // Guid values on SQLite. Done before the unique indexes are created.
            const string newUid = """
                hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-'
                    || substr('89AB', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))
                """;
            migrationBuilder.Sql($"UPDATE \"Manufacturers\" SET \"Uid\" = {newUid};");
            migrationBuilder.Sql($"UPDATE \"Foods\" SET \"Uid\" = {newUid};");
            migrationBuilder.Sql($"UPDATE \"Portions\" SET \"Uid\" = {newUid};");

            // Existing rows: the best known edit time. Manufacturers have no timestamp, so they get
            // the migration time.
            migrationBuilder.Sql("UPDATE \"Foods\" SET \"EditedAt\" = \"UpdatedAt\", \"ArrivedAt\" = \"UpdatedAt\";");
            migrationBuilder.Sql("UPDATE \"Entries\" SET \"EditedAt\" = \"LoggedAt\", \"ArrivedAt\" = \"LoggedAt\";");
            migrationBuilder.Sql("""
                UPDATE "Manufacturers" SET "EditedAt" = strftime('%Y-%m-%d %H:%M:%S', 'now'),
                    "ArrivedAt" = strftime('%Y-%m-%d %H:%M:%S', 'now');
                """);

            migrationBuilder.CreateIndex(
                name: "IX_Portions_Uid",
                table: "Portions",
                column: "Uid",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_Manufacturers_ChangeSeq",
                table: "Manufacturers",
                column: "ChangeSeq");

            migrationBuilder.CreateIndex(
                name: "IX_Manufacturers_Uid",
                table: "Manufacturers",
                column: "Uid",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_Foods_ChangeSeq",
                table: "Foods",
                column: "ChangeSeq");

            migrationBuilder.CreateIndex(
                name: "IX_Foods_Uid",
                table: "Foods",
                column: "Uid",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_Entries_ChangeSeq",
                table: "Entries",
                column: "ChangeSeq");

            // Change sequence (see SyncTriggers): every insert or update of a food, manufacturer
            // or entry raises the counter and stores the new value in the row's ChangeSeq. The
            // update triggers skip the trigger's own ChangeSeq update (the WHEN clause), so they do
            // not run again for it. A portion change touches its food, which then gets a new number.
            foreach (var table in ChangeSeqTables)
            {
                var next = $"""
                    UPDATE "SyncCounters" SET "Value" = "Value" + 1 WHERE "Id" = 1;
                    UPDATE "{table}" SET "ChangeSeq" = (SELECT "Value" FROM "SyncCounters" WHERE "Id" = 1) WHERE "Id" = NEW."Id";
                    """;
                migrationBuilder.Sql($"""
                    CREATE TRIGGER "{table}_ChangeSeq_Insert" AFTER INSERT ON "{table}"
                    BEGIN
                    {next}
                    END;
                    """);
                migrationBuilder.Sql($"""
                    CREATE TRIGGER "{table}_ChangeSeq_Update" AFTER UPDATE ON "{table}"
                    WHEN NEW."ChangeSeq" = OLD."ChangeSeq"
                    BEGIN
                    {next}
                    END;
                    """);
            }

            migrationBuilder.Sql("""
                CREATE TRIGGER "Portions_Food_Insert" AFTER INSERT ON "Portions"
                BEGIN
                UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" = NEW."FoodId";
                END;
                """);
            migrationBuilder.Sql("""
                CREATE TRIGGER "Portions_Food_Update" AFTER UPDATE ON "Portions"
                BEGIN
                UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" IN (NEW."FoodId", OLD."FoodId");
                END;
                """);
            migrationBuilder.Sql("""
                CREATE TRIGGER "Portions_Food_Delete" AFTER DELETE ON "Portions"
                BEGIN
                UPDATE "Foods" SET "ChangeSeq" = "ChangeSeq" WHERE "Id" = OLD."FoodId";
                END;
                """);

            // Existing rows get their first numbers through the update triggers, so a first pull
            // (since 0) returns them.
            migrationBuilder.Sql("UPDATE \"Manufacturers\" SET \"ChangeSeq\" = \"ChangeSeq\";");
            migrationBuilder.Sql("UPDATE \"Foods\" SET \"ChangeSeq\" = \"ChangeSeq\";");
            migrationBuilder.Sql("UPDATE \"Entries\" SET \"ChangeSeq\" = \"ChangeSeq\";");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            foreach (var trigger in Triggers)
            {
                migrationBuilder.Sql($"DROP TRIGGER IF EXISTS \"{trigger}\";");
            }

            migrationBuilder.DropTable(
                name: "SyncCounters");

            migrationBuilder.DropTable(
                name: "SyncOps");

            migrationBuilder.DropIndex(
                name: "IX_Portions_Uid",
                table: "Portions");

            migrationBuilder.DropIndex(
                name: "IX_Manufacturers_ChangeSeq",
                table: "Manufacturers");

            migrationBuilder.DropIndex(
                name: "IX_Manufacturers_Uid",
                table: "Manufacturers");

            migrationBuilder.DropIndex(
                name: "IX_Foods_ChangeSeq",
                table: "Foods");

            migrationBuilder.DropIndex(
                name: "IX_Foods_Uid",
                table: "Foods");

            migrationBuilder.DropIndex(
                name: "IX_Entries_ChangeSeq",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "Uid",
                table: "Portions");

            migrationBuilder.DropColumn(
                name: "ArrivedAt",
                table: "Manufacturers");

            migrationBuilder.DropColumn(
                name: "ChangeSeq",
                table: "Manufacturers");

            migrationBuilder.DropColumn(
                name: "EditedAt",
                table: "Manufacturers");

            migrationBuilder.DropColumn(
                name: "Uid",
                table: "Manufacturers");

            migrationBuilder.DropColumn(
                name: "ArrivedAt",
                table: "Foods");

            migrationBuilder.DropColumn(
                name: "ChangeSeq",
                table: "Foods");

            migrationBuilder.DropColumn(
                name: "EditedAt",
                table: "Foods");

            migrationBuilder.DropColumn(
                name: "Uid",
                table: "Foods");

            migrationBuilder.DropColumn(
                name: "ArrivedAt",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "ChangeSeq",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "DeletedAt",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "EditedAt",
                table: "Entries");
        }
    }
}
