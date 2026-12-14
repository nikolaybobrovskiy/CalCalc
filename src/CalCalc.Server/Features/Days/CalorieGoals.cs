using System.Text.Json.Serialization;
using CalCalc.Server.Data;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Kernel = AK0.CalCalcCore.Kernel;

namespace CalCalc.Server.Features.Days;

public sealed record CalorieGoalView(decimal WeeklyKcal, DateOnly StartDate, long DaysElapsed,
    decimal PlannedKcal, decimal ActualKcal, decimal DeltaKcal);

internal static class CalorieGoals
{
    private const string Path = "/api/calorie-goal";
    private sealed record Goal(
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? WeeklyKcal, DateOnly? StartDate);

    private static async Task<Goal?> ReadAsync(CalCalcDbContext db, CancellationToken token) =>
        await db.Users.Where(u => u.Id == db.CurrentUserId && u.WeeklyKcal != null && u.GoalStartDate != null)
            .Select(u => new Goal(u.WeeklyKcal, u.GoalStartDate)).SingleOrDefaultAsync(token);

    internal static void Map(IEndpointRouteBuilder app)
    {
        app.MapGet(Path, async (CalCalcDbContext db, CancellationToken token) =>
            TypedResults.Ok(new { goal = await ReadAsync(db, token) }));

        app.MapPut(Path, async Task<IResult> (HttpContext context, CalCalcDbContext db, CancellationToken token) =>
        {
            var (goal, error) = await JsonBody.ReadAsync<Goal>(context);
            if (goal is null) return error!;

            var errors = new ValidationErrors();
            if (goal.WeeklyKcal is not decimal weekly || !Kernel.ValidWeeklyKcal(weekly))
                errors.Add("weeklyKcal", "Enter a positive value up to 70000 with at most one decimal place.");
            if (goal.StartDate is not DateOnly start || !Kernel.ValidGoalStart(start.DayNumber))
                errors.Add("startDate", "Choose a Monday.");
            if (errors.HasErrors) return ApiErrors.Validation(errors);

            await SaveAsync(db, goal, token);
            return TypedResults.Ok(new { goal });
        });

        app.MapDelete(Path, async (CalCalcDbContext db, CancellationToken token) =>
        {
            await SaveAsync(db, null, token);
            return TypedResults.NoContent();
        });
    }

    private static async Task SaveAsync(CalCalcDbContext db, Goal? goal, CancellationToken token)
    {
        var user = await db.Users.SingleAsync(u => u.Id == db.CurrentUserId, token);
        user.WeeklyKcal = goal?.WeeklyKcal;
        user.GoalStartDate = goal?.StartDate;
        await db.SaveChangesAsync(token);
    }

    internal static async Task<CalorieGoalView?> ForDayAsync(CalCalcDbContext db, DateOnly day, CancellationToken token)
    {
        if (await ReadAsync(db, token) is not { WeeklyKcal: decimal weekly, StartDate: DateOnly start }
            || !Kernel.GoalActive(start.DayNumber, day.DayNumber)) return null;

        // Entries has both tenant and tombstone query filters. SQLite's EF decimal sum is exact.
        var actual = await db.Entries.Where(e => e.Date >= start && e.Date <= day).SumAsync(e => e.Kcal, token);
        var balance = Kernel.GoalBalance(weekly, start.DayNumber, day.DayNumber, actual);
        return new(weekly, start, balance.DaysElapsed, balance.PlannedKcal, actual, balance.DeltaKcal);
    }
}
