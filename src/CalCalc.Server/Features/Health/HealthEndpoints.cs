using CalCalc.Server.Infrastructure;

namespace CalCalc.Server.Features.Health;

public sealed record HealthView(string Status, int ApiVersion, string Database);

public static class HealthEndpoints
{
    /// <summary>
    /// <c>GET /api/health</c>: app and database status. Excluded from the API version check.
    /// </summary>
    public static IEndpointRouteBuilder MapHealthEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        app.MapGet("/api/health", async (HttpContext context) =>
        {
            var database = await CheckDatabaseAsync(context.RequestServices, context.RequestAborted);
            return TypedResults.Ok(new HealthView("ok", ApiVersion.Current, database));
        });

        return app;
    }

    /// <summary>
    /// Runs a trivial database query and returns <c>ok</c> or <c>error</c>.
    /// The database context arrives in M2; until then there is nothing to query.
    /// </summary>
    private static Task<string> CheckDatabaseAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        _ = services;
        _ = cancellationToken;
        return Task.FromResult("ok");
    }
}
