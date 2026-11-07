using System.Security.Claims;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Net.Http.Headers;

namespace CalCalc.Server.Features.Mcp;

/// <summary>
/// Guards <c>/mcp</c> (design item 77): without <c>Mcp:Token</c> the path answers <c>404</c>, as if
/// it did not exist; a missing or wrong Bearer token answers <c>401</c>. Other paths pass. The
/// token is never logged.
/// </summary>
public sealed class McpTokenMiddleware(RequestDelegate next, McpOptions options)
{
    public static readonly PathString Path = new("/mcp");

    private const string BearerPrefix = "Bearer ";

    public async Task InvokeAsync(HttpContext context, CalCalcDbContext db)
    {
        ArgumentNullException.ThrowIfNull(context);

        if (!context.Request.Path.StartsWithSegments(Path))
        {
            await next(context);
            return;
        }

        if (!options.Enabled)
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        var header = context.Request.Headers.Authorization.ToString();
        var sent = header.StartsWith(BearerPrefix, StringComparison.OrdinalIgnoreCase)
            ? header[BearerPrefix.Length..].Trim()
            : null;
        if (!options.Matches(sent))
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.Headers[HeaderNames.WWWAuthenticate] = "Bearer";
            return;
        }

        // A global token is a legacy-owner credential, never a browser-user credential.
        // Replace (do not augment) a possible cookie identity before resolving tool queries.
        var owner = await db.Users.AsNoTracking().SingleOrDefaultAsync(u => u.Id == AppUser.LegacyOwnerId, context.RequestAborted);
        if (owner is not { IsEnabled: true, PasswordHash: not null })
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.Headers[HeaderNames.WWWAuthenticate] = "Bearer";
            return;
        }
        context.User = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, owner.Id.ToString())], "McpBearer"));
        context.Response.Headers.CacheControl = "no-store";
        await next(context);
    }
}
