using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace CalCalc.Server.Data.Migrations
{
    /// <inheritdoc />
    public partial class PerWeekdayCalorieGoal : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<decimal>(
                name: "GoalMonKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalTueKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalWedKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalThuKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalFriKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalSatKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.AddColumn<decimal>(
                name: "GoalSunKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            // Preserve any existing single-number weekly goal by splitting it evenly across Mon-Sun.
            migrationBuilder.Sql("""
                UPDATE Users
                SET GoalMonKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalTueKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalWedKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalThuKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalFriKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalSatKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END,
                    GoalSunKcal = CASE WHEN ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1) <= 0 THEN '0.1' ELSE printf('%.1f', ROUND(CAST(WeeklyKcal AS REAL) / 7.0, 1)) END
                WHERE WeeklyKcal IS NOT NULL AND GoalStartDate IS NOT NULL;
                """);

            migrationBuilder.DropColumn(
                name: "WeeklyKcal",
                table: "Users");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<decimal>(
                name: "WeeklyKcal",
                table: "Users",
                type: "TEXT",
                nullable: true);

            migrationBuilder.Sql("""
                UPDATE Users
                SET WeeklyKcal = printf('%.1f',
                    ROUND(CAST(GoalMonKcal AS REAL) + CAST(GoalTueKcal AS REAL) + CAST(GoalWedKcal AS REAL)
                        + CAST(GoalThuKcal AS REAL) + CAST(GoalFriKcal AS REAL) + CAST(GoalSatKcal AS REAL)
                        + CAST(GoalSunKcal AS REAL), 1))
                WHERE GoalMonKcal IS NOT NULL AND GoalStartDate IS NOT NULL;
                """);

            migrationBuilder.DropColumn(name: "GoalMonKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalTueKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalWedKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalThuKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalFriKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalSatKcal", table: "Users");
            migrationBuilder.DropColumn(name: "GoalSunKcal", table: "Users");
        }
    }
}
