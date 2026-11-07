using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Infrastructure;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Auth;

public sealed record CreateUserInput(string? Username, string? Password, bool IsAdmin);
public sealed record UpdateUserInput(string? Username, bool IsAdmin, bool IsEnabled);
public sealed record PasswordInput(string? Password);

public static class AdminEndpoints
{
    public static void MapAdminEndpoints(this WebApplication app)
    {
        var group = app.MapGroup("/api/admin/users");
        group.AddEndpointFilter(async (context, next) =>
        {
            var db = context.HttpContext.RequestServices.GetRequiredService<CalCalcDbContext>();
            var user = await AuthEndpoints.UserAsync(context.HttpContext, db);
            return user is { IsAdmin: true, IsEnabled: true } ? await next(context) : Results.StatusCode(403);
        });
        group.MapGet("", async (CalCalcDbContext db) => Results.Ok((await db.Users.AsNoTracking().OrderBy(u => u.Username).ToListAsync()).Select(AuthUser.From)));
        group.MapPost("", async (CreateUserInput input, CalCalcDbContext db, PasswordHasher<AppUser> hasher) =>
        {
            if (!AuthEndpoints.ValidUsername(input.Username)) return ApiErrors.Validation("username", "Use 1-64 non-control characters.");
            if (!AuthEndpoints.ValidPassword(input.Password)) return ApiErrors.Validation("password", "Use 12-128 characters.");
            var user = new AppUser { Id = Guid.NewGuid(), Username = input.Username!.Trim(), NormalizedUsername = input.Username.Trim().ToUpperInvariant(), IsAdmin = input.IsAdmin, IsEnabled = true, SecurityStamp = Guid.NewGuid().ToString("N") };
            user.PasswordHash = hasher.HashPassword(user, input.Password!);
            if (await db.Users.AnyAsync(u => u.NormalizedUsername == user.NormalizedUsername)) return ApiErrors.Validation("username", "Already in use.");
            db.Users.Add(user);
            try { await db.SaveChangesAsync(); }
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex)) { return ApiErrors.Validation("username", "Already in use."); }
            return Results.Created($"/api/admin/users/{user.Id}", AuthUser.From(user));
        });
        group.MapPut("/{id:guid}", async (Guid id, UpdateUserInput input, CalCalcDbContext db) =>
        {
            if (!AuthEndpoints.ValidUsername(input.Username)) return ApiErrors.Validation("username", "Use 1-64 non-control characters.");
            await using var transaction = await db.Database.BeginTransactionAsync();
            var user = await db.Users.SingleOrDefaultAsync(u => u.Id == id);
            if (user is null) return Results.NotFound();
            if (user.IsAdmin && user.IsEnabled && (!input.IsAdmin || !input.IsEnabled)
                && !await db.Users.AnyAsync(u => u.Id != id && u.IsAdmin && u.IsEnabled))
                return ApiErrors.Conflict("At least one enabled administrator is required.");
            user.Username = input.Username!.Trim();
            user.NormalizedUsername = user.Username.ToUpperInvariant();
            user.IsAdmin = input.IsAdmin;
            user.IsEnabled = input.IsEnabled;
            user.SecurityStamp = Guid.NewGuid().ToString("N");
            if (await db.Users.AnyAsync(u => u.Id != id && u.NormalizedUsername == user.NormalizedUsername)) return ApiErrors.Validation("username", "Already in use.");
            try { await db.SaveChangesAsync(); }
            catch (DbUpdateException ex) when (DbErrors.IsUniqueViolation(ex)) { return ApiErrors.Validation("username", "Already in use."); }
            await transaction.CommitAsync();
            return Results.Ok(AuthUser.From(user));
        });
        group.MapPost("/{id:guid}/password", async (Guid id, PasswordInput input, CalCalcDbContext db, PasswordHasher<AppUser> hasher) =>
        {
            if (!AuthEndpoints.ValidPassword(input.Password)) return ApiErrors.Validation("password", "Use 12-128 characters.");
            var user = await db.Users.SingleOrDefaultAsync(u => u.Id == id);
            if (user is null) return Results.NotFound();
            user.PasswordHash = hasher.HashPassword(user, input.Password!);
            user.SecurityStamp = Guid.NewGuid().ToString("N");
            await db.SaveChangesAsync();
            return Results.NoContent();
        });
    }
}
