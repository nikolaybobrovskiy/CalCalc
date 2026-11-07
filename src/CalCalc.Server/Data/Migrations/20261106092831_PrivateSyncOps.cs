using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class PrivateSyncOps : Migration
    {
        private static readonly string[] OperationKey = ["UserId", "OpId"];
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropPrimaryKey(
                name: "PK_SyncOps",
                table: "SyncOps");

            migrationBuilder.AddColumn<Guid>(
                name: "UserId",
                table: "SyncOps",
                type: "TEXT",
                nullable: false,
                defaultValue: new Guid("4ca1ca1c-0000-4000-8000-000000000001"));

            migrationBuilder.AddPrimaryKey(
                name: "PK_SyncOps",
                table: "SyncOps",
                columns: OperationKey);

            migrationBuilder.AddForeignKey(
                name: "FK_SyncOps_Users_UserId",
                table: "SyncOps",
                column: "UserId",
                principalTable: "Users",
                principalColumn: "Id",
                onDelete: ReferentialAction.Restrict);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "FK_SyncOps_Users_UserId",
                table: "SyncOps");

            migrationBuilder.DropPrimaryKey(
                name: "PK_SyncOps",
                table: "SyncOps");

            migrationBuilder.DropColumn(
                name: "UserId",
                table: "SyncOps");

            migrationBuilder.AddPrimaryKey(
                name: "PK_SyncOps",
                table: "SyncOps",
                column: "OpId");
        }
    }
}
