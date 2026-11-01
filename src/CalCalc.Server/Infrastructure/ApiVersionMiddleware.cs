using System.Globalization;

namespace CalCalc.Server.Infrastructure;

/// <summary>
/// For <c>/api/*</c> except <c>/api/health</c>: adds <c>X-CalCalc-Api</c> to every
/// response, and answers <c>409 { "reload": true }</c> without running the endpoint
/// when the request carries the header with a different value. Requests without the
/// header pass (curl, tests).
/// </summary>
public sealed class ApiVersionMiddleware(RequestDelegate next)
{
    private static readonly PathString ApiPath = new("/api");
    private static readonly PathString HealthPath = new("/api/health");
    private static readonly string CurrentText = ApiVersion.Current.ToString(CultureInfo.InvariantCulture);

    public async Task InvokeAsync(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);

        var path = context.Request.Path;
        if (!path.StartsWithSegments(ApiPath) || path.StartsWithSegments(HealthPath))
        {
            await next(context);
            return;
        }

        context.Response.OnStarting(static state =>
        {
            ((HttpResponse)state).Headers[ApiVersion.HeaderName] = CurrentText;
            return Task.CompletedTask;
        }, context.Response);

        if (context.Request.Headers.TryGetValue(ApiVersion.HeaderName, out var sent)
            && !string.Equals(sent.ToString().Trim(), CurrentText, StringComparison.Ordinal))
        {
            context.Response.StatusCode = StatusCodes.Status409Conflict;
            await context.Response.WriteAsJsonAsync(new { reload = true });
            return;
        }

        await next(context);
    }
}
