using System.Security.Claims;

namespace CalCalc.Server.Features.Auth;

/// <summary>No CORS is enabled. Custom unsafe-request headers prevent simple-request CSRF.</summary>
public sealed class ApiSecurityMiddleware(RequestDelegate next)
{
    public async Task InvokeAsync(HttpContext context)
    {
        var request = context.Request;
        if (!request.Path.StartsWithSegments("/api")) { await next(context); return; }
        context.Response.Headers.CacheControl = "no-store";
        var unsafeMethod = !HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method) && !HttpMethods.IsOptions(request.Method);
        var origin = request.Headers.Origin;
        var expectedOrigin = $"{request.Scheme}://{request.Host}";
        if ((origin.Count > 0 && !string.Equals(origin.ToString(), expectedOrigin, StringComparison.OrdinalIgnoreCase))
            || request.Headers["Sec-Fetch-Site"] == "cross-site"
            || (unsafeMethod && request.Headers["X-CalCalc-Request"] != "1"))
        { context.Response.StatusCode = 403; return; }
        var authPath = request.Path.StartsWithSegments("/api/auth");
        if (request.Path != "/api/health" && !authPath)
        {
            if (context.User.Identity?.IsAuthenticated != true) { context.Response.StatusCode = 401; return; }
            if (request.Headers["X-CalCalc-User"] != context.User.FindFirstValue(ClaimTypes.NameIdentifier))
            {
                await Results.Problem(statusCode: 409, title: "The signed-in user changed.", extensions: new Dictionary<string, object?> { ["category"] = "user_changed" }).ExecuteAsync(context);
                return;
            }
        }
        await next(context);
    }
}
