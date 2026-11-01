using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class InitialCreate : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "Manufacturers",
                columns: table => new
                {
                    Id = table.Column<int>(type: "INTEGER", nullable: false)
                        .Annotation("Sqlite:Autoincrement", true),
                    Name = table.Column<string>(type: "TEXT", nullable: false),
                    SearchName = table.Column<string>(type: "TEXT", nullable: false),
                    IsArchived = table.Column<bool>(type: "INTEGER", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Manufacturers", x => x.Id);
                });

            migrationBuilder.CreateTable(
                name: "Foods",
                columns: table => new
                {
                    Id = table.Column<int>(type: "INTEGER", nullable: false)
                        .Annotation("Sqlite:Autoincrement", true),
                    Name = table.Column<string>(type: "TEXT", nullable: false),
                    SearchName = table.Column<string>(type: "TEXT", nullable: false),
                    ManufacturerId = table.Column<int>(type: "INTEGER", nullable: true),
                    IsFavorite = table.Column<bool>(type: "INTEGER", nullable: false),
                    Basis = table.Column<string>(type: "TEXT", nullable: false),
                    Kcal = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Protein = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Fat = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Carbs = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    StandardPortionGrams = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: true),
                    Source = table.Column<string>(type: "TEXT", nullable: false),
                    UseCount = table.Column<int>(type: "INTEGER", nullable: false),
                    LastUsedAt = table.Column<DateTime>(type: "TEXT", nullable: true),
                    IsArchived = table.Column<bool>(type: "INTEGER", nullable: false),
                    CreatedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    UpdatedAt = table.Column<DateTime>(type: "TEXT", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Foods", x => x.Id);
                    table.CheckConstraint("CK_Foods_StandardPortionGrams", "\"Basis\" <> 'PerPortion' OR (\"StandardPortionGrams\" IS NOT NULL AND CAST(\"StandardPortionGrams\" AS REAL) > 0)");
                    table.ForeignKey(
                        name: "FK_Foods_Manufacturers_ManufacturerId",
                        column: x => x.ManufacturerId,
                        principalTable: "Manufacturers",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "Entries",
                columns: table => new
                {
                    Id = table.Column<Guid>(type: "TEXT", nullable: false),
                    Date = table.Column<DateOnly>(type: "TEXT", nullable: false),
                    LoggedAt = table.Column<DateTime>(type: "TEXT", nullable: false),
                    FoodId = table.Column<int>(type: "INTEGER", nullable: false),
                    FoodName = table.Column<string>(type: "TEXT", nullable: false),
                    Grams = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    PortionFraction = table.Column<decimal>(type: "TEXT", nullable: true),
                    KcalPer100g = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    ProteinPer100g = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    FatPer100g = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    CarbsPer100g = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Kcal = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Protein = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Fat = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false),
                    Carbs = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Entries", x => x.Id);
                    table.ForeignKey(
                        name: "FK_Entries_Foods_FoodId",
                        column: x => x.FoodId,
                        principalTable: "Foods",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Restrict);
                });

            migrationBuilder.CreateTable(
                name: "Portions",
                columns: table => new
                {
                    Id = table.Column<int>(type: "INTEGER", nullable: false)
                        .Annotation("Sqlite:Autoincrement", true),
                    FoodId = table.Column<int>(type: "INTEGER", nullable: false),
                    Name = table.Column<string>(type: "TEXT", nullable: false),
                    Grams = table.Column<decimal>(type: "TEXT", precision: 18, scale: 1, nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_Portions", x => x.Id);
                    table.ForeignKey(
                        name: "FK_Portions_Foods_FoodId",
                        column: x => x.FoodId,
                        principalTable: "Foods",
                        principalColumn: "Id",
                        onDelete: ReferentialAction.Cascade);
                });

            migrationBuilder.CreateIndex(
                name: "IX_Entries_Date",
                table: "Entries",
                column: "Date");

            migrationBuilder.CreateIndex(
                name: "IX_Entries_FoodId",
                table: "Entries",
                column: "FoodId");

            migrationBuilder.CreateIndex(
                name: "IX_Foods_ManufacturerId",
                table: "Foods",
                column: "ManufacturerId");

            migrationBuilder.CreateIndex(
                name: "IX_Foods_SearchName",
                table: "Foods",
                column: "SearchName");

            migrationBuilder.CreateIndex(
                name: "IX_Manufacturers_SearchName",
                table: "Manufacturers",
                column: "SearchName",
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_Portions_FoodId",
                table: "Portions",
                column: "FoodId");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "Entries");

            migrationBuilder.DropTable(
                name: "Portions");

            migrationBuilder.DropTable(
                name: "Foods");

            migrationBuilder.DropTable(
                name: "Manufacturers");
        }
    }
}
