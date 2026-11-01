using CalCalc.Server.Data;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Health;

public sealed record HealthView(string Status, int ApiVersion, string Database);

public static partial class HealthEndpoints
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

    /// <summary>Runs a trivial database query and returns <c>ok</c> or <c>error</c>.</summary>
    private static async Task<string> CheckDatabaseAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        try
        {
            var db = services.GetRequiredService<CalCalcDbContext>();
            var value = await db.Database.SqlQueryRaw<int>("SELECT 1 AS \"Value\"").SingleAsync(cancellationToken);
            return value == 1 ? "ok" : "error";
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            LogDatabaseCheckFailed(services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(HealthEndpoints)), ex);
            return "error";
        }
    }

    [LoggerMessage(Level = LogLevel.Error, Message = "Health check database query failed")]
    private static partial void LogDatabaseCheckFailed(ILogger logger, Exception exception);
}
