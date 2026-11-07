using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Foods;
using Microsoft.EntityFrameworkCore;
using ModelContextProtocol;
using ModelContextProtocol.Server;

namespace CalCalc.Server.Features.Mcp;

/// <summary>A food as <c>search_foods</c> returns it: the values as printed, for <see cref="Basis"/>.</summary>
public sealed record McpFood(
    Guid Uid,
    string Name,
    string? Manufacturer,
    NutritionBasis Basis,
    decimal Kcal,
    decimal Protein,
    decimal Fat,
    decimal Carbs,
    decimal? StandardPortionGrams,
    string? Barcode);

/// <summary>A logged food entry as <c>recent_entries</c> returns it.</summary>
public sealed record McpEntry(
    DateOnly Date,
    DateTime LoggedAt,
    Guid FoodUid,
    string FoodName,
    decimal? Grams,
    decimal? PortionFraction,
    decimal Kcal);

/// <summary>Answer of <c>recent_entries</c>: the range actually read and its entries.</summary>
public sealed record McpEntries(DateOnly From, DateOnly To, bool Capped, IReadOnlyList<McpEntry> Entries);

/// <summary>
/// The two read-only MCP tools (design item 77). They only read: queries are no-tracking and
/// nothing calls <c>SaveChanges</c>. The log line holds the tool name, duration and result count,
/// never the query or food names.
/// </summary>
[McpServerToolType]
public sealed partial class CalCalcTools(CalCalcDbContext db, FoodSearch search, ILogger<CalCalcTools> logger)
{
    public const string SearchFoodsName = "search_foods";
    public const string RecentEntriesName = "recent_entries";
    public const int MaxSearchLimit = 20;
    public const int DefaultSearchLimit = 10;
    public const int MaxRangeDays = 7;

    [McpServerTool(Name = SearchFoodsName, ReadOnly = true, Destructive = false, Idempotent = true, OpenWorld = false)]
    [Description("Searches the foods in CalCalc (archived foods are left out). Names that start with the query come first, then the others by name. "
        + "The text is matched inside the food name and the manufacturer name, ignoring case; search with a short word or the start of a word (for example \"творог\"), not a whole sentence. "
        + "An 8- or 13-digit barcode finds the food with that barcode. Kcal, protein, fat and carbs are per 100 g when basis is Per100g and per one standard portion when basis is PerPortion.")]
    public async Task<IReadOnlyList<McpFood>> SearchFoodsAsync(
        [Description("Text to look for in food and manufacturer names, or a barcode.")] string query,
        [Description("How many foods to return, 1 to 20; 10 when not given.")] int? limit = null,
        CancellationToken cancellationToken = default)
    {
        var stopwatch = Stopwatch.StartNew();
        var take = Math.Clamp(limit ?? DefaultSearchLimit, 1, MaxSearchLimit);
        // The shared token acts for no user: no user's favourites or usage may rank the result.
        var found = await search.SearchSharedAsync(query, take, cancellationToken);

        var ids = found.Select(f => f.Id).ToList();
        var uids = await db.Foods.AsNoTracking()
            .Where(f => ids.Contains(f.Id))
            .Select(f => new { f.Id, f.Uid })
            .ToDictionaryAsync(f => f.Id, f => f.Uid, cancellationToken);

        var foods = found
            .Select(f => new McpFood(uids[f.Id], f.Name, f.ManufacturerName, f.Basis, f.Kcal, f.Protein, f.Fat, f.Carbs,
                f.StandardPortionGrams, f.Barcode))
            .ToList();
        LogTool(logger, SearchFoodsName, (long)stopwatch.Elapsed.TotalMilliseconds, foods.Count);
        return foods;
    }

    [McpServerTool(Name = RecentEntriesName, ReadOnly = true, Destructive = false, Idempotent = true, OpenWorld = false)]
    [Description("Lists the food entries the user logged from one date to another (both included, at most 7 days; a longer range is cut to the 7 days that end on 'to'). "
        + "Each entry has its date, the server time it was logged (UTC), the food's uid and name, the amount (grams, or portionFraction = number of standard portions) and its kcal. "
        + "Quick entries (kcal typed in without a food) are not listed. Use it for phrases such as \"the same as yesterday\".")]
    public async Task<McpEntries> RecentEntriesAsync(
        [Description("First day, yyyy-MM-dd.")] string from,
        [Description("Last day, yyyy-MM-dd; not before 'from'.")] string to,
        CancellationToken cancellationToken = default)
    {
        var stopwatch = Stopwatch.StartNew();
        var first = ParseDate(from, nameof(from));
        var last = ParseDate(to, nameof(to));
        if (last < first)
        {
            throw new McpException("'to' must not be before 'from'.");
        }

        var capped = last.DayNumber - first.DayNumber + 1 > MaxRangeDays;
        if (capped)
        {
            first = last.AddDays(-(MaxRangeDays - 1));
        }

        // The global query filter hides deleted entries.
        var rows = await db.Entries.AsNoTracking()
            .Where(e => e.Kind == EntryKind.Food && e.Food != null && e.Date >= first && e.Date <= last)
            .OrderBy(e => e.Date)
            .ThenBy(e => e.LoggedAt)
            .Select(e => new McpEntry(e.Date, e.LoggedAt, e.Food!.Uid, e.FoodName, e.Grams, e.PortionFraction, e.Kcal))
            .ToListAsync(cancellationToken);
        // SQLite gives the stored UTC time back without its kind; mark it, so it is written with "Z".
        var entries = rows.Select(e => e with { LoggedAt = DateTime.SpecifyKind(e.LoggedAt, DateTimeKind.Utc) }).ToList();

        LogTool(logger, RecentEntriesName, (long)stopwatch.Elapsed.TotalMilliseconds, entries.Count);
        return new McpEntries(first, last, capped, entries);
    }

    private static DateOnly ParseDate(string? text, string name) =>
        DateOnly.TryParseExact(text?.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? date
            : throw new McpException($"'{name}' must be a date in the form yyyy-MM-dd.");

    [LoggerMessage(Level = LogLevel.Information, Message = "MCP tool {Tool} finished in {ElapsedMs} ms with {Count} results")]
    private static partial void LogTool(ILogger logger, string tool, long elapsedMs, int count);
}
