using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace CalCalc.Server.Data.Migrations;

[DbContext(typeof(CalCalcDbContext))]
[Migration("20261106092228_RestoreEntryTriggers")]
public sealed class RestoreEntryTriggers : Migration
{
    protected override void Up(MigrationBuilder migrationBuilder)
    {
            // Adding the foreign key rebuilds Entries in SQLite and drops its SQL triggers.
            migrationBuilder.Sql("""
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
                """);
    }
    protected override void Down(MigrationBuilder migrationBuilder) { }
}
