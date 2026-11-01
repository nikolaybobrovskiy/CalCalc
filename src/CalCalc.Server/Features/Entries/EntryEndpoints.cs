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

        var errors = new ValidationErrors();
        input.Validate(errors);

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
            if (!errors.HasErrors)
            {
                food = new Food();
                FoodEndpoints.Apply(food, newFood);
            }
        }

        if (food is not null && input.PortionFraction is not null && input.Grams is null && food.StandardPortionGrams is null)
        {
            errors.Add("portionFraction", "The food has no standard portion weight.");
        }
        else if (food is not null && input.PortionFraction is { } fraction && input.Grams is null && !errors.Contains("portionFraction"))
        {
            CheckGramsFromFraction(errors, food, fraction);
        }

        if (errors.HasErrors)
        {
            return ApiErrors.Validation(errors);
        }

        var isNewFood = input.NewFood is not null;
        var entry = new Entry
        {
            Id = input.Id!.Value,
            Date = input.Date!.Value,
            PortionFraction = input.PortionFraction,
        };
        ApplyAmount(entry, food!, input.Grams, input.PortionFraction, Nutrition.Per100g(food!));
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
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
            {
                // A parallel request with the same id won the race; nothing of this one is kept.
                await transaction.RollbackAsync(cancellationToken);
                db.ChangeTracker.Clear();
                var winner = await LoadViewAsync(db, entry.Id, cancellationToken);
                if (winner is null)
                {
                    throw;
                }

                return TypedResults.Ok(winner);
            }
        }

        return TypedResults.Created($"/api/entries/{entry.Id}", await LoadViewAsync(db, entry.Id, cancellationToken));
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
        if (!errors.HasErrors && input.PortionFraction is not null && entry.Food!.StandardPortionGrams is null)
        {
            errors.Add("portionFraction", "The food has no standard portion weight.");
        }
        else if (!errors.HasErrors && input.PortionFraction is { } fraction)
        {
            CheckGramsFromFraction(errors, entry.Food!, fraction);
        }

        if (errors.HasErrors)
        {
            return ApiErrors.Validation(errors);
        }

        entry.Date = input.Date!.Value;
        if (input.Grams is not null || input.PortionFraction is not null)
        {
            var snapshot = new NutritionValues(entry.KcalPer100g, entry.ProteinPer100g, entry.FatPer100g, entry.CarbsPer100g);
            entry.PortionFraction = input.PortionFraction;
            ApplyAmount(entry, entry.Food!, input.Grams, input.PortionFraction, snapshot);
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

        db.Entries.Remove(entry);
        await db.SaveChangesAsync(cancellationToken);
        return TypedResults.NoContent();
    }

    /// <summary>The grams a fraction converts to must also satisfy the grams rule (0 &lt; g ≤ 5000).</summary>
    private static void CheckGramsFromFraction(ValidationErrors errors, Food food, decimal fraction)
    {
        var grams = Nutrition.GramsFromFraction(food, fraction);
        if (grams <= 0 || grams > InputRules.MaxGrams)
        {
            errors.Add("portionFraction", $"This fraction gives {grams} g; the amount must be more than 0 and at most {InputRules.MaxGrams} g.");
        }
    }

    /// <summary>Sets grams (from grams or a fraction), the per-100 g snapshot and the totals.</summary>
    private static void ApplyAmount(Entry entry, Food food, decimal? grams, decimal? fraction, NutritionValues per100g)
    {
        entry.Grams = fraction is { } f ? Nutrition.GramsFromFraction(food, f) : grams!.Value;
        entry.KcalPer100g = per100g.Kcal;
        entry.ProteinPer100g = per100g.Protein;
        entry.FatPer100g = per100g.Fat;
        entry.CarbsPer100g = per100g.Carbs;

        var totals = Nutrition.ForEntry(per100g, entry.Grams);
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
