using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Entries;

/// <summary>Minimal API group <c>/api/entries</c>.</summary>
public static class EntryEndpoints
{
    public static IEndpointRouteBuilder MapEntryEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        var group = app.MapGroup("/api/entries");
        group.MapPost("/", CreateAsync);
        group.MapPut("/{id:guid}", UpdateAsync);
        group.MapDelete("/{id:guid}", DeleteAsync);
        return app;
    }

    /// <summary>
    /// Creates an entry, or returns the existing one with <c>200</c> when the id is already
    /// stored. A <c>newFood</c> and the entry are written in one transaction.
    /// </summary>
    private static async Task<IResult> CreateAsync(HttpContext context, CalCalcDbContext db)
    {
        var cancellationToken = context.RequestAborted;
        var (input, readError) = await JsonBody.ReadAsync<EntryCreate>(context);
        if (readError is not null)
        {
            return readError;
        }

        if (input!.Id is { } existingId && existingId != Guid.Empty
            && await LoadViewAsync(db, existingId, cancellationToken) is { } existing)
        {
            return TypedResults.Ok(existing);
        }

        if (input.Id is { } deletedId && deletedId != Guid.Empty && await IsDeletedAsync(db, deletedId, cancellationToken))
        {
            return EntryDeleted(deletedId);
        }

        var errors = new ValidationErrors();
        input.Validate(errors);

        if (input.Quick is { } quick)
        {
            return await CreateQuickAsync(db, input, quick, errors, cancellationToken);
        }

        Food? food = null;
        if (input.FoodId is { } foodId && input.NewFood is null)
        {
            food = await db.Foods.AsNoTracking().SingleOrDefaultAsync(f => f.Id == foodId, cancellationToken);
            if (food is null)
            {
                errors.Add("foodId", "The food does not exist.");
            }
            else if (food.IsArchived)
            {
                errors.Add("foodId", "The food is archived.");
            }
        }
        else if (input.NewFood is { } newFood && input.FoodId is null)
        {
            await FoodEndpoints.CheckManufacturerAsync(db, newFood.ManufacturerId, null, errors, "newFood.manufacturerId", cancellationToken);
            FoodEndpoints.CheckPortionIds(null, newFood, errors, "newFood.");
            await FoodEndpoints.CheckBarcodeAsync(db, newFood.NormalizedBarcode, null, isArchived: false, errors, "newFood.barcode", cancellationToken);
            if (!errors.HasErrors)
            {
                food = new Food();
                FoodEndpoints.Apply(food, newFood);
            }
        }

        if (food is not null)
        {
            CheckAmountForFood(errors, food, input.Grams, input.PortionFraction);
        }

        if (errors.HasErrors)
        {
            if (errors.Contains("newFood.barcode") && await ExistingAnswerAsync(db, input.Id, cancellationToken) is { } stored)
            {
                // A parallel request with the same id stored this entry and its food (with the
                // barcode) after the check at the top; answer as for a repeated request.
                return stored;
            }

            return ApiErrors.Validation(errors);
        }

        var isNewFood = input.NewFood is not null;
        var entry = new Entry
        {
            Id = input.Id!.Value,
            Date = input.Date!.Value,
        };
        if (Nutrition.IsPortionOnly(food!))
        {
            ApplyPortionFraction(entry, Nutrition.OnePortion(food!), input.PortionFraction!.Value);
        }
        else
        {
            ApplyGrams(entry, food!, input.Grams, input.PortionFraction, Nutrition.Per100g(food!));
        }
        entry.FoodName = food!.Name;
        entry.LoggedAt = DateTime.UtcNow;
        if (isNewFood)
        {
            food.UseCount = 1;
            food.LastUsedAt = entry.LoggedAt;
            entry.Food = food;
        }
        else
        {
            entry.FoodId = food.Id;
        }

        db.Entries.Add(entry);

        await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
        {
            try
            {
                await db.SaveChangesAsync(cancellationToken);
                if (!isNewFood)
                {
                    // Incremented in SQL, so parallel entries for the same food each count.
                    await db.Foods
                        .Where(f => f.Id == entry.FoodId)
                        .ExecuteUpdateAsync(
                            s => s.SetProperty(f => f.UseCount, f => f.UseCount + 1)
                                // Never moves back when a request that started earlier commits later.
                                .SetProperty(
                                    f => f.LastUsedAt,
                                    f => f.LastUsedAt == null || f.LastUsedAt < entry.LoggedAt ? entry.LoggedAt : f.LastUsedAt),
                            cancellationToken);
                }

                await transaction.CommitAsync(cancellationToken);
            }
            catch (DbUpdateException ex) when (DbErrors.IsBarcodeViolation(ex))
            {
                // A parallel write gave the barcode to another food after the check above.
                await transaction.RollbackAsync(cancellationToken);
                db.ChangeTracker.Clear();
                if (await ExistingAnswerAsync(db, entry.Id, cancellationToken) is { } stored)
                {
                    // That write was a parallel request with the same id: answer as for a repeat.
                    return stored;
                }

                return ApiErrors.Validation(
                    await FoodEndpoints.BarcodeRaceErrorsAsync(db, food.Barcode, null, "newFood.barcode", cancellationToken));
            }
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
            {
                // A parallel request with the same id won the race; nothing of this one is kept.
                await transaction.RollbackAsync(cancellationToken);
                db.ChangeTracker.Clear();
                var winner = await LoadViewAsync(db, entry.Id, cancellationToken);
                if (winner is null)
                {
                    if (await IsDeletedAsync(db, entry.Id, cancellationToken))
                    {
                        return EntryDeleted(entry.Id);
                    }

                    throw;
                }

                return TypedResults.Ok(winner);
            }
        }

        return TypedResults.Created($"/api/entries/{entry.Id}", await LoadViewAsync(db, entry.Id, cancellationToken));
    }

    /// <summary>
    /// Creates a quick entry: the typed values are stored as they are, with no food, so no food
    /// is touched and no usage count changes.
    /// </summary>
    private static async Task<IResult> CreateQuickAsync(
        CalCalcDbContext db, EntryCreate input, QuickInput quick, ValidationErrors errors, CancellationToken cancellationToken)
    {
        if (errors.HasErrors)
        {
            return ApiErrors.Validation(errors);
        }

        var entry = new Entry
        {
            Id = input.Id!.Value,
            Date = input.Date!.Value,
            LoggedAt = DateTime.UtcNow,
            FoodName = "",
        };
        ApplyQuick(entry, quick);
        db.Entries.Add(entry);

        try
        {
            await db.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
        {
            // A parallel request with the same id won the race.
            db.ChangeTracker.Clear();
            var winner = await LoadViewAsync(db, entry.Id, cancellationToken);
            if (winner is null)
            {
                if (await IsDeletedAsync(db, entry.Id, cancellationToken))
                {
                    return EntryDeleted(entry.Id);
                }

                throw;
            }

            return TypedResults.Ok(winner);
        }

        return TypedResults.Created($"/api/entries/{entry.Id}", await LoadViewAsync(db, entry.Id, cancellationToken));
    }

    /// <summary>A quick entry: the typed kcal, protein, fat and carbs (empty means 0) and the note.</summary>
    private static void ApplyQuick(Entry entry, QuickInput quick)
    {
        entry.Kind = EntryKind.Quick;
        entry.Note = quick.CleanNote();
        entry.Kcal = quick.Kcal!.Value;
        entry.Protein = quick.Protein ?? 0m;
        entry.Fat = quick.Fat ?? 0m;
        entry.Carbs = quick.Carbs ?? 0m;
    }

    /// <summary>
    /// Changes the date and optionally the amount. An amount is recomputed from the entry's
    /// own per-100 g snapshot; a fraction uses the food's current standard portion only to
    /// get grams. Without an amount, grams and totals stay unchanged.
    /// </summary>
    private static async Task<IResult> UpdateAsync(Guid id, HttpContext context, CalCalcDbContext db)
    {
        var cancellationToken = context.RequestAborted;
        var entry = await db.Entries.Include(e => e.Food).SingleOrDefaultAsync(e => e.Id == id, cancellationToken);
        if (entry is null)
        {
            return EntryNotFound(id);
        }

        var (input, readError) = await JsonBody.ReadAsync<EntryUpdate>(context);
        if (readError is not null)
        {
            return readError;
        }

        var errors = new ValidationErrors();
        input!.Validate(errors);
        if (!errors.HasErrors && entry.Kind == EntryKind.Quick)
        {
            if (input.Grams is not null || input.PortionFraction is not null)
            {
                errors.Add("grams", "A quick entry has no grams or portion fraction.");
            }
            else if (input.Quick is { Kcal: null })
            {
                errors.Add("quick.kcal", "Required.");
            }
        }
        else if (!errors.HasErrors && input.Quick is not null)
        {
            errors.Add("quick", "This entry has a food; quick values are only for a quick entry.");
        }
        else if (!errors.HasErrors && entry.Grams is null && input.Grams is not null)
        {
            errors.Add("grams", "This entry is logged in portions and has no weight; enter a portion fraction.");
        }
        else if (!errors.HasErrors && entry.Grams is not null && input.PortionFraction is { } fraction)
        {
            if (entry.Food!.StandardPortionGrams is null)
            {
                errors.Add("portionFraction", "The food has no standard portion weight.");
            }
            else
            {
                CheckGramsFromFraction(errors, entry.Food!, fraction);
            }
        }

        if (errors.HasErrors)
        {
            return ApiErrors.Validation(errors);
        }

        entry.Date = input.Date!.Value;
        if (entry.Kind == EntryKind.Quick)
        {
            if (input.Quick is { } quick)
            {
                ApplyQuick(entry, quick);
            }
        }
        else if (entry.Grams is null && input.PortionFraction is { } portionFraction)
        {
            // A portion-only entry: its own per-portion snapshot, no grams.
            var onePortion = new NutritionValues(
                entry.KcalPerPortion!.Value, entry.ProteinPerPortion!.Value, entry.FatPerPortion!.Value, entry.CarbsPerPortion!.Value);
            ApplyPortionFraction(entry, onePortion, portionFraction);
        }
        else if (entry.Grams is not null && (input.Grams is not null || input.PortionFraction is not null))
        {
            var snapshot = new NutritionValues(
                entry.KcalPer100g!.Value, entry.ProteinPer100g!.Value, entry.FatPer100g!.Value, entry.CarbsPer100g!.Value);
            ApplyGrams(entry, entry.Food!, input.Grams, input.PortionFraction, snapshot);
        }

        await db.SaveChangesAsync(cancellationToken);
        return TypedResults.Ok(await LoadViewAsync(db, id, cancellationToken));
    }

    private static async Task<IResult> DeleteAsync(Guid id, CalCalcDbContext db, CancellationToken cancellationToken)
    {
        var entry = await db.Entries.SingleOrDefaultAsync(e => e.Id == id, cancellationToken);
        if (entry is null)
        {
            return EntryNotFound(id);
        }

        // Kept as a tombstone so sync can tell other devices about the delete.
        entry.DeletedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(cancellationToken);
        return TypedResults.NoContent();
    }

    /// <summary>True when the id belongs to a deleted entry (a tombstone).</summary>
    private static Task<bool> IsDeletedAsync(CalCalcDbContext db, Guid id, CancellationToken cancellationToken) =>
        db.Entries.IgnoreQueryFilters().AnyAsync(e => e.Id == id && e.DeletedAt != null, cancellationToken);

    /// <summary>
    /// The answer for an entry id that is stored by now: <c>200</c> with the entry, or the deleted
    /// answer for a tombstone; null when the id is unknown.
    /// </summary>
    private static async Task<IResult?> ExistingAnswerAsync(CalCalcDbContext db, Guid? id, CancellationToken cancellationToken)
    {
        if (id is not { } entryId || entryId == Guid.Empty)
        {
            return null;
        }

        if (await LoadViewAsync(db, entryId, cancellationToken) is { } existing)
        {
            return TypedResults.Ok(existing);
        }

        return await IsDeletedAsync(db, entryId, cancellationToken) ? EntryDeleted(entryId) : null;
    }

    /// <summary>A create with the id of a deleted entry: a delete wins, so the entry does not come back.</summary>
    private static Microsoft.AspNetCore.Http.HttpResults.ProblemHttpResult EntryDeleted(Guid id) =>
        ApiErrors.Conflict($"Entry {id} was deleted.");

    /// <summary>The grams a fraction converts to must also satisfy the grams rule (0 &lt; g ≤ 5000).</summary>
    private static void CheckGramsFromFraction(ValidationErrors errors, Food food, decimal fraction)
    {
        var grams = Nutrition.GramsFromFraction(food, fraction);
        if (grams <= 0 || grams > InputRules.MaxGrams)
        {
            errors.Add("portionFraction", $"This fraction gives {grams} g; the amount must be more than 0 and at most {InputRules.MaxGrams} g.");
        }
    }

    /// <summary>
    /// Checks the amount for a food at logging time. A portion-only food takes a fraction
    /// only; other foods need a weight for a fraction.
    /// </summary>
    private static void CheckAmountForFood(ValidationErrors errors, Food food, decimal? grams, decimal? fraction)
    {
        // A malformed amount (both sent, or a bad value) is already reported; do not add a second error.
        if (errors.Contains("grams") || errors.Contains("portionFraction"))
        {
            return;
        }

        if (Nutrition.IsPortionOnly(food))
        {
            if (grams is not null)
            {
                errors.Add("grams", "This food has no weight; enter the amount as a portion fraction.");
            }

            return;
        }

        if (fraction is not { } f)
        {
            return;
        }

        if (food.StandardPortionGrams is null)
        {
            errors.Add("portionFraction", "The food has no standard portion weight.");
        }
        else
        {
            CheckGramsFromFraction(errors, food, f);
        }
    }

    /// <summary>
    /// A grams entry: grams (from grams or a fraction), the per-100 g snapshot and the totals.
    /// </summary>
    private static void ApplyGrams(Entry entry, Food food, decimal? grams, decimal? fraction, NutritionValues per100g)
    {
        entry.PortionFraction = fraction;
        entry.Grams = fraction is { } f ? Nutrition.GramsFromFraction(food, f) : grams!.Value;
        entry.KcalPer100g = per100g.Kcal;
        entry.ProteinPer100g = per100g.Protein;
        entry.FatPer100g = per100g.Fat;
        entry.CarbsPer100g = per100g.Carbs;
        entry.KcalPerPortion = null;
        entry.ProteinPerPortion = null;
        entry.FatPerPortion = null;
        entry.CarbsPerPortion = null;

        var totals = Nutrition.ForEntry(per100g, entry.Grams.Value);
        entry.Kcal = totals.Kcal;
        entry.Protein = totals.Protein;
        entry.Fat = totals.Fat;
        entry.Carbs = totals.Carbs;
    }

    /// <summary>
    /// A portion-only entry: no grams, the per-portion snapshot, and totals = portion × fraction.
    /// </summary>
    private static void ApplyPortionFraction(Entry entry, NutritionValues onePortion, decimal fraction)
    {
        entry.PortionFraction = fraction;
        entry.Grams = null;
        entry.KcalPer100g = null;
        entry.ProteinPer100g = null;
        entry.FatPer100g = null;
        entry.CarbsPer100g = null;
        entry.KcalPerPortion = onePortion.Kcal;
        entry.ProteinPerPortion = onePortion.Protein;
        entry.FatPerPortion = onePortion.Fat;
        entry.CarbsPerPortion = onePortion.Carbs;

        var totals = Nutrition.ForPortionFraction(onePortion, fraction);
        entry.Kcal = totals.Kcal;
        entry.Protein = totals.Protein;
        entry.Fat = totals.Fat;
        entry.Carbs = totals.Carbs;
    }

    private static async Task<EntryView?> LoadViewAsync(CalCalcDbContext db, Guid id, CancellationToken cancellationToken)
    {
        var entry = await db.Entries.AsNoTracking()
            .Include(e => e.Food).ThenInclude(f => f!.Manufacturer)
            .SingleOrDefaultAsync(e => e.Id == id, cancellationToken);
        return entry is null ? null : EntryView.From(entry);
    }

    private static Microsoft.AspNetCore.Http.HttpResults.ProblemHttpResult EntryNotFound(Guid id) =>
        ApiErrors.NotFound($"Entry {id} does not exist.");
}
