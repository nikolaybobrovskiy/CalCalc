using CalCalc.Server.Data;
using CalCalc.Server.Domain;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Foods;

/// <summary>
/// Food search for <c>GET /api/foods</c>. Matching uses SQLite <c>instr</c> on the
/// normalised <c>SearchName</c> of the food and its manufacturer, so <c>%</c> and <c>_</c>
/// in the typed text are ordinary characters.
/// </summary>
public sealed class FoodSearch(CalCalcDbContext db)
{
    public const int DefaultLimit = 20;
    public const int MaxLimit = 50;

    /// <summary>
    /// Not archived, and the normalised query is contained in the food's or the
    /// manufacturer's <c>SearchName</c> (an empty query does not filter). Order: favourites,
    /// names that start with the query, <c>UseCount</c> desc, <c>LastUsedAt</c> desc, name.
    /// <paramref name="limit"/> is clamped to 1–50.
    /// </summary>
    public async Task<List<FoodSearchItem>> SearchAsync(string? q, int limit, CancellationToken cancellationToken = default)
    {
        var query = SearchText.Normalize(q ?? "");
        limit = Math.Clamp(limit, 1, MaxLimit);

        var foods = db.Foods.AsNoTracking().Where(f => !f.IsArchived);

        if (query.Length > 0)
        {
            foods = foods.Where(f =>
                SqlFunctions.Instr(f.SearchName, query) > 0
                || (f.Manufacturer != null && SqlFunctions.Instr(f.Manufacturer.SearchName, query) > 0));
        }

        var page = await foods
            .OrderByDescending(f => f.IsFavorite)
            .ThenByDescending(f => SqlFunctions.Instr(f.SearchName, query) == 1)
            .ThenByDescending(f => f.UseCount)
            .ThenByDescending(f => f.LastUsedAt)
            .ThenBy(f => f.Name)
            .ThenBy(f => f.Id)
            .Take(limit)
            .Include(f => f.Manufacturer)
            .Include(f => f.Portions)
            .AsSplitQuery()
            .ToListAsync(cancellationToken);

        return page.Select(FoodMapping.ToSearchItem).ToList();
    }
}
