using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Manufacturers;

/// <summary>Minimal API group <c>/api/manufacturers</c>.</summary>
public static class ManufacturerEndpoints
{
    public const int SearchLimit = 20;

    public static IEndpointRouteBuilder MapManufacturerEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        var group = app.MapGroup("/api/manufacturers");

        // Contains via instr, archived excluded; starts-with before contains, then name.
        group.MapGet("/", async (string? q, CalCalcDbContext db, CancellationToken cancellationToken) =>
        {
            var query = SearchText.Normalize(q ?? "");
            var manufacturers = db.Manufacturers.AsNoTracking().Where(m => !m.IsArchived);
            if (query.Length > 0)
            {
                manufacturers = manufacturers.Where(m => SqlFunctions.Instr(m.SearchName, query) > 0);
            }

            var page = await manufacturers
                .OrderByDescending(m => SqlFunctions.Instr(m.SearchName, query) == 1)
                .ThenBy(m => m.Name)
                .Take(SearchLimit)
                .Select(m => new ManufacturerView(m.Id, m.Name))
                .ToListAsync(cancellationToken);

            return TypedResults.Ok(page);
        });

        // Idempotent by normalised name: an existing one is returned with 200 (unarchived first).
        group.MapPost("/", async Task<IResult> (HttpContext context, CalCalcDbContext db) =>
        {
            var (input, readError) = await JsonBody.ReadAsync<ManufacturerInput>(context);
            if (readError is not null)
            {
                return readError;
            }

            var errors = new ValidationErrors();
            input!.Validate(errors);
            if (errors.HasErrors)
            {
                return ApiErrors.Validation(errors);
            }

            var searchName = SearchText.Normalize(input.Name!);
            var existing = await ReturnExistingAsync(db, searchName, context.RequestAborted);
            if (existing is not null)
            {
                return existing;
            }

            var manufacturer = new Manufacturer { Name = input.Name!.Trim() };
            db.Manufacturers.Add(manufacturer);
            try
            {
                await db.SaveChangesAsync(context.RequestAborted);
            }
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
            {
                // Another request created the same name in the meantime.
                db.ChangeTracker.Clear();
                return (await ReturnExistingAsync(db, searchName, context.RequestAborted))!;
            }

            return TypedResults.Created($"/api/manufacturers/{manufacturer.Id}", ManufacturerView.From(manufacturer));
        });

        group.MapPut("/{id:int}", async Task<IResult> (int id, HttpContext context, CalCalcDbContext db) =>
        {
            var manufacturer = await db.Manufacturers.SingleOrDefaultAsync(m => m.Id == id, context.RequestAborted);
            if (manufacturer is null)
            {
                return NotFound(id);
            }

            var (input, readError) = await JsonBody.ReadAsync<ManufacturerInput>(context);
            if (readError is not null)
            {
                return readError;
            }

            var errors = new ValidationErrors();
            input!.Validate(errors);
            if (errors.HasErrors)
            {
                return ApiErrors.Validation(errors);
            }

            var searchName = SearchText.Normalize(input.Name!);
            if (await db.Manufacturers.AnyAsync(m => m.SearchName == searchName && m.Id != id, context.RequestAborted))
            {
                return ApiErrors.Conflict("A manufacturer with this name already exists.");
            }

            manufacturer.Name = input.Name!.Trim();
            try
            {
                await db.SaveChangesAsync(context.RequestAborted);
            }
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex))
            {
                return ApiErrors.Conflict("A manufacturer with this name already exists.");
            }

            return TypedResults.Ok(ManufacturerView.From(manufacturer));
        });

        group.MapDelete("/{id:int}", async (int id, CalCalcDbContext db, CancellationToken cancellationToken) =>
        {
            var manufacturer = await db.Manufacturers.SingleOrDefaultAsync(m => m.Id == id, cancellationToken);
            if (manufacturer is null)
            {
                return (IResult)NotFound(id);
            }

            manufacturer.IsArchived = true;
            await db.SaveChangesAsync(cancellationToken);
            return TypedResults.NoContent();
        });

        return app;
    }

    private static async Task<IResult?> ReturnExistingAsync(CalCalcDbContext db, string searchName, CancellationToken cancellationToken)
    {
        var existing = await db.Manufacturers.SingleOrDefaultAsync(m => m.SearchName == searchName, cancellationToken);
        if (existing is null)
        {
            return null;
        }

        if (existing.IsArchived)
        {
            existing.IsArchived = false;
            await db.SaveChangesAsync(cancellationToken);
        }

        return TypedResults.Ok(ManufacturerView.From(existing));
    }

    private static Microsoft.AspNetCore.Http.HttpResults.ProblemHttpResult NotFound(int id) =>
        ApiErrors.NotFound($"Manufacturer {id} does not exist.");
}
