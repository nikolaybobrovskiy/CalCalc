using System.Text.Json.Serialization;
using AK0.CalCalcCore;
using CalCalc.Server.Data;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Kernel = AK0.CalCalcCore.Kernel;

namespace CalCalc.Server.Features.Days;

public sealed record WeekdayKcalView(
    decimal Monday,
    decimal Tuesday,
    decimal Wednesday,
    decimal Thursday,
    decimal Friday,
    decimal Saturday,
    decimal Sunday);

public sealed record CalorieGoalSettingsView(WeekdayKcalView Days, decimal WeeklyKcal, DateOnly StartDate);

public sealed record CalorieGoalView(
    decimal WeeklyKcal,
    decimal DayKcal,
    DateOnly StartDate,
    long DaysElapsed,
    decimal PlannedKcal,
    decimal ActualKcal,
    decimal DeltaKcal);

internal static class CalorieGoals
{
    private const string Path = "/api/calorie-goal";

    private sealed record WeekdayKcalInput(
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Monday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Tuesday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Wednesday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Thursday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Friday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Saturday,
        [property: JsonNumberHandling(JsonNumberHandling.Strict)] decimal? Sunday);

    private sealed record GoalInput(WeekdayKcalInput? Days, DateOnly? StartDate);

    private sealed record StoredGoal(WeekdayPlan Plan, DateOnly StartDate);

    private static WeekdayKcalView ToView(WeekdayPlan plan) =>
        new(plan.Mon, plan.Tue, plan.Wed, plan.Thu, plan.Fri, plan.Sat, plan.Sun);

    private static CalorieGoalSettingsView ToSettingsView(StoredGoal goal) =>
        new(ToView(goal.Plan), Kernel.WeeklyKcalTotal(goal.Plan), goal.StartDate);

    private static async Task<StoredGoal?> ReadAsync(CalCalcDbContext db, CancellationToken token)
    {
        var row = await db.Users
            .Where(u => u.Id == db.CurrentUserId
                && u.GoalStartDate != null
                && u.GoalMonKcal != null && u.GoalTueKcal != null && u.GoalWedKcal != null
                && u.GoalThuKcal != null && u.GoalFriKcal != null && u.GoalSatKcal != null && u.GoalSunKcal != null)
            .Select(u => new
            {
                Mon = u.GoalMonKcal!.Value,
                Tue = u.GoalTueKcal!.Value,
                Wed = u.GoalWedKcal!.Value,
                Thu = u.GoalThuKcal!.Value,
                Fri = u.GoalFriKcal!.Value,
                Sat = u.GoalSatKcal!.Value,
                Sun = u.GoalSunKcal!.Value,
                Start = u.GoalStartDate!.Value,
            })
            .SingleOrDefaultAsync(token);

        if (row is null) return null;
        return new StoredGoal(
            new WeekdayPlan(row.Mon, row.Tue, row.Wed, row.Thu, row.Fri, row.Sat, row.Sun),
            row.Start);
    }

    internal static void Map(IEndpointRouteBuilder app)
    {
        app.MapGet(Path, async (CalCalcDbContext db, CancellationToken token) =>
        {
            var stored = await ReadAsync(db, token);
            return TypedResults.Ok(new { goal = stored is null ? null : ToSettingsView(stored) });
        });

        app.MapPut(Path, async Task<IResult> (HttpContext context, CalCalcDbContext db, CancellationToken token) =>
        {
            var (input, error) = await JsonBody.ReadAsync<GoalInput>(context);
            if (input is null) return error!;

            var errors = new ValidationErrors();
            WeekdayPlan plan = default;
            if (input.Days is null)
            {
                errors.Add("days", "Enter daily calorie targets.");
            }
            else
            {
                var d = input.Days;
                var allPresentAndValid =
                    CheckDay(errors, "days.monday", d.Monday, out var mon)
                    & CheckDay(errors, "days.tuesday", d.Tuesday, out var tue)
                    & CheckDay(errors, "days.wednesday", d.Wednesday, out var wed)
                    & CheckDay(errors, "days.thursday", d.Thursday, out var thu)
                    & CheckDay(errors, "days.friday", d.Friday, out var fri)
                    & CheckDay(errors, "days.saturday", d.Saturday, out var sat)
                    & CheckDay(errors, "days.sunday", d.Sunday, out var sun);

                if (allPresentAndValid)
                {
                    plan = new WeekdayPlan(mon, tue, wed, thu, fri, sat, sun);
                    if (!Kernel.ValidWeekdayPlan(plan))
                    {
                        errors.Add("days", "Weekly total must be greater than 0 kcal.");
                    }
                }
            }

            if (input.StartDate is not DateOnly start || !Kernel.ValidGoalStart(start.DayNumber))
            {
                errors.Add("startDate", "Choose a Monday.");
            }

            if (errors.HasErrors) return ApiErrors.Validation(errors);

            var stored = new StoredGoal(plan, input.StartDate!.Value);
            await SaveAsync(db, stored, token);
            return TypedResults.Ok(new { goal = ToSettingsView(stored) });
        });

        app.MapDelete(Path, async (CalCalcDbContext db, CancellationToken token) =>
        {
            await SaveAsync(db, null, token);
            return TypedResults.NoContent();
        });
    }

    private static bool CheckDay(ValidationErrors errors, string key, decimal? raw, out decimal value)
    {
        if (raw is decimal v && Kernel.ValidDayKcal(v))
        {
            value = v;
            return true;
        }
        value = 0m;
        errors.Add(key, "Enter 0 to 10000 kcal, with at most one decimal place.");
        return false;
    }

    private static async Task SaveAsync(CalCalcDbContext db, StoredGoal? goal, CancellationToken token)
    {
        var user = await db.Users.SingleAsync(u => u.Id == db.CurrentUserId, token);
        if (goal is null)
        {
            user.GoalMonKcal = null;
            user.GoalTueKcal = null;
            user.GoalWedKcal = null;
            user.GoalThuKcal = null;
            user.GoalFriKcal = null;
            user.GoalSatKcal = null;
            user.GoalSunKcal = null;
            user.GoalStartDate = null;
        }
        else
        {
            user.GoalMonKcal = goal.Plan.Mon;
            user.GoalTueKcal = goal.Plan.Tue;
            user.GoalWedKcal = goal.Plan.Wed;
            user.GoalThuKcal = goal.Plan.Thu;
            user.GoalFriKcal = goal.Plan.Fri;
            user.GoalSatKcal = goal.Plan.Sat;
            user.GoalSunKcal = goal.Plan.Sun;
            user.GoalStartDate = goal.StartDate;
        }
        await db.SaveChangesAsync(token);
    }

    internal static async Task<CalorieGoalView?> ForDayAsync(CalCalcDbContext db, DateOnly day, CancellationToken token)
    {
        if (await ReadAsync(db, token) is not { } stored || !Kernel.GoalActive(stored.StartDate.DayNumber, day.DayNumber))
        {
            return null;
        }

        // Entries has both tenant and tombstone query filters. SQLite's EF decimal sum is exact.
        var actual = await db.Entries
            .Where(e => e.Date >= stored.StartDate && e.Date <= day)
            .SumAsync(e => e.Kcal, token);
        var balance = Kernel.GoalBalance(stored.Plan, stored.StartDate.DayNumber, day.DayNumber, actual);
        return new(balance.WeeklyKcal, balance.DayKcal, stored.StartDate, balance.DaysElapsed,
            balance.PlannedKcal, actual, balance.DeltaKcal);
    }
}
