using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Foods;

/// <summary>Minimal API group <c>/api/foods</c>.</summary>
public static class FoodEndpoints
{
    public static IEndpointRouteBuilder MapFoodEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        var group = app.MapGroup("/api/foods");

        // limit is read as text so a bad value becomes a field error, not a bare binding failure.
        group.MapGet("/", async Task<IResult> (string? q, string? limit, FoodSearch search, CancellationToken cancellationToken) =>
        {
            var take = FoodSearch.DefaultLimit;
            if (!string.IsNullOrEmpty(limit)
                && !int.TryParse(limit, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out take))
            {
                return ApiErrors.Validation("limit", "Must be a whole number.");
            }

            return TypedResults.Ok(await search.SearchAsync(q, take, cancellationToken));
        });

        group.MapGet("/{id:int}", async (int id, CalCalcDbContext db, CancellationToken cancellationToken) =>
        {
            var food = await LoadAsync(db, id, cancellationToken);
            return food is null ? (IResult)FoodNotFound(id) : TypedResults.Ok(FoodMapping.ToView(food));
        });

        group.MapPost("/", async Task<IResult> (HttpContext context, CalCalcDbContext db) =>
        {
            var (input, readError) = await JsonBody.ReadAsync<FoodInput>(context);
            if (readError is not null)
            {
                return readError;
            }

            var errors = new ValidationErrors();
            input!.Validate(errors);
            await CheckManufacturerAsync(db, input.ManufacturerId, null, errors, "manufacturerId", context.RequestAborted);
            CheckPortionIds(null, input, errors, "");
            if (errors.HasErrors)
            {
                return ApiErrors.Validation(errors);
            }

            var food = new Food();
            Apply(food, input);
            db.Foods.Add(food);
            await db.SaveChangesAsync(context.RequestAborted);

            var created = await LoadAsync(db, food.Id, context.RequestAborted);
            return TypedResults.Created($"/api/foods/{food.Id}", FoodMapping.ToView(created!));
        });

        group.MapPut("/{id:int}", async Task<IResult> (int id, HttpContext context, CalCalcDbContext db) =>
        {
            var food = await db.Foods.Include(f => f.Portions).SingleOrDefaultAsync(f => f.Id == id, context.RequestAborted);
            if (food is null)
            {
                return FoodNotFound(id);
            }

            var (input, readError) = await JsonBody.ReadAsync<FoodInput>(context);
            if (readError is not null)
            {
                return readError;
            }

            var errors = new ValidationErrors();
            input!.Validate(errors);
            await CheckManufacturerAsync(db, input.ManufacturerId, food.ManufacturerId, errors, "manufacturerId", context.RequestAborted);
            CheckPortionIds(food, input, errors, "");
            if (errors.HasErrors)
            {
                return ApiErrors.Validation(errors);
            }

            // Entries keep their own snapshots; nothing here touches them.
            Apply(food, input);
            await db.SaveChangesAsync(context.RequestAborted);

            var updated = await LoadAsync(db, id, context.RequestAborted);
            return TypedResults.Ok(FoodMapping.ToView(updated!));
        });

        group.MapPost("/{id:int}/favorite", (int id, CalCalcDbContext db, CancellationToken cancellationToken) =>
            SetFlagAsync(db, id, f => f.IsFavorite = true, cancellationToken));

        group.MapDelete("/{id:int}/favorite", (int id, CalCalcDbContext db, CancellationToken cancellationToken) =>
            SetFlagAsync(db, id, f => f.IsFavorite = false, cancellationToken));

        group.MapDelete("/{id:int}", (int id, CalCalcDbContext db, CancellationToken cancellationToken) =>
            SetFlagAsync(db, id, f => f.IsArchived = true, cancellationToken));

        return app;
    }

    /// <summary>
    /// Checks <c>ManufacturerId</c> for a write: it must exist, and must not be archived unless
    /// it is the one the food already has (<paramref name="currentId"/>).
    /// </summary>
    public static async Task CheckManufacturerAsync(
        CalCalcDbContext db, int? manufacturerId, int? currentId, ValidationErrors errors, string key, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(db);
        ArgumentNullException.ThrowIfNull(errors);

        if (manufacturerId is not { } id)
        {
            return;
        }

        var manufacturer = await db.Manufacturers.AsNoTracking().SingleOrDefaultAsync(m => m.Id == id, cancellationToken);
        if (manufacturer is null)
        {
            errors.Add(key, "The manufacturer does not exist.");
        }
        else if (manufacturer.IsArchived && id != currentId)
        {
            errors.Add(key, "The manufacturer is archived.");
        }
    }

    /// <summary>Copies a validated input onto a food. Portions with an id are updated, others added, missing ones removed.</summary>
    public static void Apply(Food food, FoodInput input)
    {
        ArgumentNullException.ThrowIfNull(food);
        ArgumentNullException.ThrowIfNull(input);

        food.Name = input.Name!.Trim();
        food.ManufacturerId = input.ManufacturerId;
        food.Basis = input.Basis!.Value;
        food.Kcal = input.Kcal!.Value;
        food.Protein = input.Protein!.Value;
        food.Fat = input.Fat!.Value;
        food.Carbs = input.Carbs!.Value;
        food.StandardPortionGrams = input.StandardPortionGrams;
        food.IsFavorite = input.IsFavorite;
        food.Source = input.Source!.Value;

        var portions = input.Portions ?? [];
        var keptIds = portions.Where(p => p.Id is not null).Select(p => p.Id!.Value).ToHashSet();
        food.Portions.RemoveAll(p => !keptIds.Contains(p.Id));

        foreach (var dto in portions)
        {
            var portion = dto.Id is { } portionId ? food.Portions.Single(p => p.Id == portionId) : new Portion();
            portion.Name = dto.Name!.Trim();
            portion.Grams = dto.Grams!.Value;
            if (dto.Id is null)
            {
                food.Portions.Add(portion);
            }
        }
    }

    /// <summary>A portion id in the body must belong to the food being updated; a new food has none.</summary>
    public static void CheckPortionIds(Food? food, FoodInput input, ValidationErrors errors, string prefix)
    {
        ArgumentNullException.ThrowIfNull(input);
        ArgumentNullException.ThrowIfNull(errors);

        var portions = input.Portions ?? [];
        var seen = new HashSet<int>();
        for (var i = 0; i < portions.Count; i++)
        {
            if (portions[i]?.Id is not { } portionId)
            {
                continue;
            }

            if (food is null || !food.Portions.Any(p => p.Id == portionId) || !seen.Add(portionId))
            {
                errors.Add($"{prefix}portions[{i}].id", "The portion does not exist for this food.");
            }
        }
    }

    public static Microsoft.AspNetCore.Http.HttpResults.ProblemHttpResult FoodNotFound(int id) =>
        ApiErrors.NotFound($"Food {id} does not exist.");

    private static Task<Food?> LoadAsync(CalCalcDbContext db, int id, CancellationToken cancellationToken) =>
        db.Foods.AsNoTracking()
            .Include(f => f.Manufacturer)
            .Include(f => f.Portions)
            .SingleOrDefaultAsync(f => f.Id == id, cancellationToken);

    private static async Task<IResult> SetFlagAsync(CalCalcDbContext db, int id, Action<Food> set, CancellationToken cancellationToken)
    {
        var food = await db.Foods.SingleOrDefaultAsync(f => f.Id == id, cancellationToken);
        if (food is null)
        {
            return FoodNotFound(id);
        }

        set(food);
        await db.SaveChangesAsync(cancellationToken);
        return TypedResults.NoContent();
    }
}
