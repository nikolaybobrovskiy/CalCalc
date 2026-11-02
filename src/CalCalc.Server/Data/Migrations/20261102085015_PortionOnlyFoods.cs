using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class PortionOnlyFoods : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropCheckConstraint(
                name: "CK_Foods_StandardPortionGrams",
                table: "Foods");

            migrationBuilder.AlterColumn<decimal>(
                name: "ProteinPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1);

            migrationBuilder.AlterColumn<decimal>(
                name: "KcalPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1);

            migrationBuilder.AlterColumn<decimal>(
                name: "Grams",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1);

            migrationBuilder.AlterColumn<decimal>(
                name: "FatPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1);

            migrationBuilder.AlterColumn<decimal>(
                name: "CarbsPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1);

            migrationBuilder.AddColumn<decimal>(
                name: "CarbsPerPortion",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "FatPerPortion",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "KcalPerPortion",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "ProteinPerPortion",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "CarbsPerPortion",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "FatPerPortion",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "KcalPerPortion",
                table: "Entries");

            migrationBuilder.DropColumn(
                name: "ProteinPerPortion",
                table: "Entries");

            migrationBuilder.AlterColumn<decimal>(
                name: "ProteinPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: false,
                defaultValue: 0m,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1,
                oldNullable: true);

            migrationBuilder.AlterColumn<decimal>(
                name: "KcalPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: false,
                defaultValue: 0m,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1,
                oldNullable: true);

            migrationBuilder.AlterColumn<decimal>(
                name: "Grams",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: false,
                defaultValue: 0m,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1,
                oldNullable: true);

            migrationBuilder.AlterColumn<decimal>(
                name: "FatPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: false,
                defaultValue: 0m,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1,
                oldNullable: true);

            migrationBuilder.AlterColumn<decimal>(
                name: "CarbsPer100g",
                table: "Entries",
                type: "TEXT",
                precision: 18,
                scale: 1,
                nullable: false,
                defaultValue: 0m,
                oldClrType: typeof(decimal),
                oldType: "TEXT",
                oldPrecision: 18,
                oldScale: 1,
                oldNullable: true);

            migrationBuilder.AddCheckConstraint(
                name: "CK_Foods_StandardPortionGrams",
                table: "Foods",
                sql: "\"Basis\" <> 'PerPortion' OR (\"StandardPortionGrams\" IS NOT NULL AND CAST(\"StandardPortionGrams\" AS REAL) > 0)");
        }
    }
}
