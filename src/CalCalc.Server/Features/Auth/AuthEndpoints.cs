using System.Security.Claims;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Auth;

public sealed record AuthUser(Guid Id, string Username, bool IsAdmin, bool IsEnabled, bool IsLegacyOwner)
{
    public static AuthUser From(AppUser user) => new(user.Id, user.Username, user.IsAdmin, user.IsEnabled, user.Id == AppUser.LegacyOwnerId);
}
public sealed record LoginInput(string? Username, string? Password);

public static partial class AuthEndpoints
{
    [LoggerMessage(Level = LogLevel.Warning, Message = "Login is disabled for the legacy owner. Set Auth__BootstrapUsername and Auth__BootstrapPassword (12-128 characters), restart, then remove both settings.")]
    private static partial void LogBootstrapRequired(ILogger logger);

    public const string Scheme = "CalCalc";

    /// <summary>Fixed 30-day sign-in lifetime; sliding renewal extends it only while the user is active.</summary>
    public static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(30);
    public static void AddCalCalcAuth(this IServiceCollection services)
    {
        services.AddScoped<PasswordHasher<AppUser>>();
        services.AddSingleton<LoginThrottle>();
        services.AddAuthentication(Scheme).AddCookie(Scheme, options =>
        {
            options.Cookie.Name = "CalCalc.Auth";
            options.Cookie.HttpOnly = true;
            options.Cookie.SameSite = SameSiteMode.Strict;
            options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
            options.ExpireTimeSpan = SessionLifetime;
            // Framework policy: a request after half the lifetime has passed issues a fresh cookie.
            options.SlidingExpiration = true;
            options.Events.OnRedirectToLogin = context => { context.Response.StatusCode = 401; return Task.CompletedTask; };
            options.Events.OnRedirectToAccessDenied = context => { context.Response.StatusCode = 403; return Task.CompletedTask; };
            options.Events.OnValidatePrincipal = async context =>
            {
                var db = context.HttpContext.RequestServices.GetRequiredService<CalCalcDbContext>();
                var id = context.Principal?.FindFirstValue(ClaimTypes.NameIdentifier);
                var user = Guid.TryParse(id, out var parsed) ? await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == parsed) : null;
                if (user is null || !user.IsEnabled || user.PasswordHash is null || user.SecurityStamp != context.Principal?.FindFirstValue("stamp"))
                    context.RejectPrincipal();
            };
        });
    }

    public static void MapAuthEndpoints(this WebApplication app)
    {
        app.MapGet("/api/auth/me", async (HttpContext context, CalCalcDbContext db) =>
        {
            var user = await UserAsync(context, db);
            return user is null ? Results.Unauthorized() : Results.Ok(AuthUser.From(user));
        });
        app.MapPost("/api/auth/login", async (LoginInput input, HttpContext context, CalCalcDbContext db, PasswordHasher<AppUser> hasher, LoginThrottle throttle) =>
        {
            var validName = ValidUsername(input.Username);
            var name = validName ? input.Username!.Trim().ToUpperInvariant() : "";
            // Do not trust X-Forwarded-For from the internet. A loopback proxy shares one
            // address budget; per-account and global budgets remain independent of it.
            if (!throttle.TryBegin(name, context.Connection.RemoteIpAddress?.ToString() ?? "unknown", out var reservation))
            {
                context.Response.Headers.RetryAfter = "300";
                return Results.StatusCode(429);
            }
            if (!validName || !ValidPassword(input.Password)) return Results.Unauthorized();
            var user = await db.Users.SingleOrDefaultAsync(u => u.NormalizedUsername == name, context.RequestAborted);
            var verified = hasher.VerifyHashedPassword(user ?? throttle.DummyUser, user?.PasswordHash ?? throttle.DummyHash, input.Password!);
            if (user is not { IsEnabled: true, PasswordHash: not null } || verified == PasswordVerificationResult.Failed)
                return Results.Unauthorized();
            throttle.Succeeded(reservation);
            var identity = new ClaimsIdentity(new[] { new Claim(ClaimTypes.NameIdentifier, user.Id.ToString()), new Claim("stamp", user.SecurityStamp) }, Scheme);
            await context.SignInAsync(Scheme, new ClaimsPrincipal(identity), new AuthenticationProperties { IsPersistent = true });
            return Results.Ok(AuthUser.From(user));
        });
        app.MapPost("/api/auth/logout", async (HttpContext context) =>
        {
            await context.SignOutAsync(Scheme);
            return Results.NoContent();
        });
    }

    public static bool ValidUsername(string? username) => username is { Length: >= 1 and <= 64 } && username.Trim().Length > 0 && !username.Any(char.IsControl);
    public static bool ValidPassword(string? password) => password is { Length: >= 12 and <= 128 };
    public static Task<AppUser?> UserAsync(HttpContext context, CalCalcDbContext db) =>
        Guid.TryParse(context.User.FindFirstValue(ClaimTypes.NameIdentifier), out var id)
            ? db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == id, context.RequestAborted)
            : Task.FromResult<AppUser?>(null);

    public static async Task BootstrapAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var owner = await db.Users.SingleAsync(u => u.Id == AppUser.LegacyOwnerId, cancellationToken);
        if (owner.PasswordHash is not null) return;
        var config = services.GetRequiredService<IConfiguration>();
        var username = config["Auth:BootstrapUsername"];
        var password = config["Auth:BootstrapPassword"];
        if (!ValidUsername(username) || !ValidPassword(password))
        {
            LogBootstrapRequired(services.GetRequiredService<ILoggerFactory>().CreateLogger("AuthBootstrap"));
            return;
        }
        owner.Username = username!.Trim();
        owner.NormalizedUsername = owner.Username.ToUpperInvariant();
        owner.SecurityStamp = Guid.NewGuid().ToString("N");
        owner.PasswordHash = scope.ServiceProvider.GetRequiredService<PasswordHasher<AppUser>>().HashPassword(owner, password!);
        await db.SaveChangesAsync(cancellationToken);
    }
}
