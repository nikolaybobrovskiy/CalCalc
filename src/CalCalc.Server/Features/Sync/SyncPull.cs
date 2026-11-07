using System.Globalization;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Sync;

/// <summary>
/// <c>GET /api/sync/pull</c>: foods (with portions), manufacturers and entries changed after a
/// cursor, in change-sequence order, one page at a time.
/// </summary>
public static class SyncPull
{
    public const int DefaultLimit = 500;
    public const int MaxLimit = 1000;

    /// <summary>
    /// Query: <c>since</c> (cursor, default 0 = everything), <c>entriesFrom</c> (required,
    /// <c>yyyy-MM-dd</c>, the first day of the device's entry window) and <c>limit</c> (rows per page,
    /// default 500, clamped to 1–1000). Entries dated from <c>entriesFrom</c> come in full; changed
    /// entries dated earlier come only by id (the device drops its copy); deleted entries come as
    /// tombstones whatever their date.
    /// </summary>
    public static async Task<IResult> PullAsync(string? since, string? entriesFrom, string? limit, CalCalcDbContext db, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(db);

        var errors = new ValidationErrors();
        long after = 0;
        if (!string.IsNullOrEmpty(since)
            && (!long.TryParse(since, NumberStyles.Integer, CultureInfo.InvariantCulture, out after) || after < 0))
        {
            errors.Add("since", "Must be a whole number, 0 or more.");
        }

        DateOnly windowStart = default;
        if (string.IsNullOrEmpty(entriesFrom))
        {
            errors.Add("entriesFrom", "Required.");
        }
        else if (!DateOnly.TryParseExact(entriesFrom, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out windowStart))
        {
            errors.Add("entriesFrom", "Use the format yyyy-MM-dd.");
        }

        var take = DefaultLimit;
        if (!string.IsNullOrEmpty(limit) && !int.TryParse(limit, NumberStyles.Integer, CultureInfo.InvariantCulture, out take))
        {
            errors.Add("limit", "Must be a whole number.");
        }

        if (errors.HasErrors)
        {
            return ApiErrors.Validation(errors);
        }

        take = Math.Clamp(take, 1, MaxLimit);

        // Every row numbered up to this value is committed: SQLite has one writer at a time and the
        // triggers number rows inside the writing transaction. Rows changed again after this read get
        // a higher number and come in a later pull.
        var upTo = await db.SyncCounters.AsNoTracking().Select(c => c.Value).SingleAsync(cancellationToken);
        var reset = after > upTo;
        if (reset)
        {
            after = 0;
        }

        var manufacturers = await db.Manufacturers.AsNoTracking()
            .Where(m => m.ChangeSeq > after && m.ChangeSeq <= upTo)
            .OrderBy(m => m.ChangeSeq)
            .Take(take + 1)
            .ToListAsync(cancellationToken);

        var foods = await db.Foods.AsNoTracking()
            .Where(f => f.ChangeSeq > after && f.ChangeSeq <= upTo)
            .OrderBy(f => f.ChangeSeq)
            .Take(take + 1)
            .Include(f => f.Manufacturer)
            .Include(f => f.Portions)
            .Include(f => f.UserStates)
            .AsSplitQuery()
            .ToListAsync(cancellationToken);

        // A change of the caller's own favourite or usage of a food sends that food again, with the
        // caller's state, though the shared food row did not change. Other users' changes are not
        // visible here (query filter), so they never add rows to this user's pages.
        var changedStates = await db.FoodUserStates.AsNoTracking()
            .Where(s => s.ChangeSeq > after && s.ChangeSeq <= upTo)
            .OrderBy(s => s.ChangeSeq)
            .Take(take + 1)
            .Select(s => new { s.ChangeSeq, s.FoodId })
            .ToListAsync(cancellationToken);
        var stateFoodIds = changedStates.Select(s => s.FoodId).Distinct().ToList();
        var stateFoods = stateFoodIds.Count == 0
            ? []
            : (await db.Foods.AsNoTracking()
                .Where(f => stateFoodIds.Contains(f.Id))
                .Include(f => f.Manufacturer)
                .Include(f => f.Portions)
                .Include(f => f.UserStates)
                .AsSplitQuery()
                .ToListAsync(cancellationToken)).ToDictionary(f => f.Id);

        var entries = await db.Entries.IgnoreQueryFilters(["Deleted"]).AsNoTracking()
            .Where(e => e.ChangeSeq > after && e.ChangeSeq <= upTo)
            .OrderBy(e => e.ChangeSeq)
            .Take(take + 1)
            .Include(e => e.Food)
            .ToListAsync(cancellationToken);

        // Each table gave at most take + 1 rows in order, so the first take of the merged list are the
        // take lowest numbers overall, and anything left over means there is another page.
        var merged = manufacturers.Select(m => (Seq: m.ChangeSeq, Row: (object)m))
            .Concat(foods.Select(f => (Seq: f.ChangeSeq, Row: (object)f)))
            .Concat(changedStates.Select(s => (Seq: s.ChangeSeq, Row: (object)stateFoods[s.FoodId])))
            .Concat(entries.Select(e => (Seq: e.ChangeSeq, Row: (object)e)))
            .OrderBy(r => r.Seq)
            .ToList();
        var hasMore = merged.Count > take;
        var page = merged.Take(take).ToList();
        var cursor = hasMore ? page[^1].Seq : Math.Max(upTo, after);

        var view = new SyncPullView(
            cursor,
            hasMore,
            reset,
            page.Select(r => r.Row).OfType<Manufacturer>().Select(ToSync).ToList(),
            page.Select(r => r.Row).OfType<Food>().GroupBy(f => f.Uid).Select(g => ToSync(g.Last())).ToList(),
            page.Select(r => r.Row).OfType<Entry>().Where(e => e.DeletedAt is null && e.Date >= windowStart).Select(ToSync).ToList(),
            page.Select(r => r.Row).OfType<Entry>().Where(e => e.DeletedAt is not null)
                .Select(e => new DeletedEntrySync(e.Id, Utc(e.DeletedAt!.Value))).ToList(),
            page.Select(r => r.Row).OfType<Entry>().Where(e => e.DeletedAt is null && e.Date < windowStart).Select(e => e.Id).ToList());

        return TypedResults.Ok(view);
    }

    /// <summary>SQLite returns times without a kind; they are stored as UTC.</summary>
    public static DateTime Utc(DateTime time) => DateTime.SpecifyKind(time, DateTimeKind.Utc);

    public static ManufacturerSync ToSync(Manufacturer manufacturer)
    {
        ArgumentNullException.ThrowIfNull(manufacturer);
        return new ManufacturerSync(manufacturer.Uid, manufacturer.Name, manufacturer.IsArchived, Utc(manufacturer.EditedAt));
    }

    public static FoodSync ToSync(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);
        return new FoodSync(
            food.Uid,
            food.Name,
            food.Manufacturer?.Uid,
            food.IsFavorite,
            food.Basis,
            food.Kcal,
            food.Protein,
            food.Fat,
            food.Carbs,
            food.StandardPortionGrams,
            food.Source,
            food.UseCount,
            food.LastUsedAt is { } lastUsed ? Utc(lastUsed) : null,
            food.IsArchived,
            Utc(food.EditedAt),
            food.Portions.OrderBy(p => p.Id).Select(p => new PortionSync(p.Uid, p.Name, p.Grams)).ToList(),
            food.Barcode);
    }

    public static EntrySync ToSync(Entry entry)
    {
        ArgumentNullException.ThrowIfNull(entry);
        var view = EntryView.From(entry);
        return new EntrySync(
            entry.Id,
            entry.Date,
            entry.Kind,
            entry.Food?.Uid,
            view.FoodName,
            entry.Note,
            entry.Grams,
            entry.PortionFraction,
            entry.Kcal,
            entry.Protein,
            entry.Fat,
            entry.Carbs,
            entry.KcalPerPortion,
            entry.ProteinPerPortion,
            entry.FatPerPortion,
            entry.CarbsPerPortion,
            entry.KcalPer100g,
            entry.ProteinPer100g,
            entry.FatPer100g,
            entry.CarbsPer100g,
            Utc(entry.LoggedAt),
            Utc(entry.EditedAt));
    }
}
