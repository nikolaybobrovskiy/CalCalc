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

    public async Task InvokeAsync(HttpContext context)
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

        await next(context);
    }
}
