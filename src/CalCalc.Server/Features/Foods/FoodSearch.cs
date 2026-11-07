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
    /// manufacturer's <c>SearchName</c> (an empty query does not filter). Order (the calling user's own favourites and usage): favourites,
    /// names that start with the query, <c>UseCount</c> desc, <c>LastUsedAt</c> desc, name.
    /// When the query is a barcode (<see cref="Barcode.QueryCodes"/>), the food that is not archived
    /// with that barcode comes first, before favourites, and is not repeated below.
    /// <paramref name="limit"/> is clamped to 1–50.
    /// </summary>
    public Task<List<FoodSearchItem>> SearchAsync(string? q, int limit, CancellationToken cancellationToken = default) =>
        SearchCoreAsync(q, limit, personal: true, cancellationToken);

    /// <summary>
    /// The same matching with an order that uses no user's state at all (names that start with the
    /// query, then name): for callers that act for no particular user, such as the shared MCP token.
    /// </summary>
    public Task<List<FoodSearchItem>> SearchSharedAsync(string? q, int limit, CancellationToken cancellationToken = default) =>
        SearchCoreAsync(q, limit, personal: false, cancellationToken);

    private async Task<List<FoodSearchItem>> SearchCoreAsync(string? q, int limit, bool personal, CancellationToken cancellationToken)
    {
        var query = SearchText.Normalize(q ?? "");
        limit = Math.Clamp(limit, 1, MaxLimit);

        var codes = Barcode.QueryCodes(q);
        List<Data.Entities.Food> byBarcode = codes.Count == 0
            ? []
            : await db.Foods.AsNoTracking()
                .Where(f => !f.IsArchived && f.Barcode != null && codes.Contains(f.Barcode))
                .OrderBy(f => f.Id)
                .Take(limit)
                .Include(f => f.Manufacturer)
                .Include(f => f.UserStates)
                .Include(f => f.Portions)
                .AsSplitQuery()
                .ToListAsync(cancellationToken);
        var barcodeIds = byBarcode.Select(f => f.Id).ToList();

        var foods = db.Foods.AsNoTracking().Where(f => !f.IsArchived);

        if (query.Length > 0)
        {
            foods = foods.Where(f =>
                SqlFunctions.Instr(f.SearchName, query) > 0
                || (f.Manufacturer != null && SqlFunctions.Instr(f.Manufacturer.SearchName, query) > 0));
        }

        if (barcodeIds.Count > 0)
        {
            foods = foods.Where(f => !barcodeIds.Contains(f.Id));
        }

        var ordered = personal
            ? foods
                .OrderByDescending(f => f.UserStates.Any(s => s.IsFavorite))
                .ThenByDescending(f => SqlFunctions.Instr(f.SearchName, query) == 1)
                .ThenByDescending(f => f.UserStates.Select(s => s.UseCount).FirstOrDefault())
                .ThenByDescending(f => f.UserStates.Select(s => s.LastUsedAt).FirstOrDefault())
                .ThenBy(f => f.Name)
                .ThenBy(f => f.Id)
            : foods
                .OrderByDescending(f => SqlFunctions.Instr(f.SearchName, query) == 1)
                .ThenBy(f => f.Name)
                .ThenBy(f => f.Id);
        var page = await ordered
            .Take(limit - byBarcode.Count)
            .Include(f => f.Manufacturer)
            .Include(f => f.UserStates)
            .Include(f => f.Portions)
            .AsSplitQuery()
            .ToListAsync(cancellationToken);

        return byBarcode.Concat(page).Select(FoodMapping.ToSearchItem).ToList();
    }
}
