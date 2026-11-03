using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class Barcodes : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "Barcode",
                table: "Foods",
                type: "TEXT",
                maxLength: 13,
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "IX_Foods_Barcode",
                table: "Foods",
                column: "Barcode",
                unique: true,
                filter: "\"Barcode\" IS NOT NULL AND \"IsArchived\" = 0");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Foods_Barcode",
                table: "Foods");

            migrationBuilder.DropColumn(
                name: "Barcode",
                table: "Foods");
        }
    }
}
