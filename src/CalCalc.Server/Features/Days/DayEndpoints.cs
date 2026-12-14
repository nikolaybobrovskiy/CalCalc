using System.Globalization;
using Kernel = AK0.CalCalcCore.Kernel;
using CalCalc.Server.Data;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Days;

/// <summary>A day: its entries in logging order and totals summed from the stored entry values.</summary>
public sealed record DayView(DateOnly Date, NutritionValues Totals, IReadOnlyList<EntryView> Entries,
    CalorieGoalView? CalorieGoal);

public static class DayEndpoints
{
    /// <summary><c>GET /api/days/{date}</c>. Totals are sums of stored entry totals, not rounded again.</summary>
    public static IEndpointRouteBuilder MapDayEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);
        CalorieGoals.Map(app);

        // The date is read as text so a bad value becomes a field error on "date".
        app.MapGet("/api/days/{date}", async Task<IResult> (string date, CalCalcDbContext db, CancellationToken cancellationToken) =>
        {
            if (!DateOnly.TryParseExact(date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var day))
            {
                return ApiErrors.Validation("date", "Use the format yyyy-MM-dd.");
            }

            var entries = await db.Entries.AsNoTracking()
                .Where(e => e.Date == day)
                .Include(e => e.Food).ThenInclude(f => f!.Manufacturer)
                .OrderBy(e => e.LoggedAt)
                .ToListAsync(cancellationToken);

            AK0.CalCalcCore.NutritionValues accumulated = default;
            foreach (var entry in entries)
            {
                accumulated = Kernel.AddNutritionTotals(accumulated,
                    new AK0.CalCalcCore.NutritionValues(entry.Kcal, entry.Protein, entry.Fat, entry.Carbs));
            }
            var totals = Nutrition.FromCore(Kernel.FinalizeDayTotals(accumulated));

            var balance = await CalorieGoals.ForDayAsync(db, day, cancellationToken);
            return TypedResults.Ok(new DayView(day, totals, entries.Select(EntryView.From).ToList(), balance));
        });

        return app;
    }
}
