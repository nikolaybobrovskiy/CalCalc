using CalCalc.Server.Data;
using CalCalc.Server.Features.Auth;
using CalCalc.Server.Features.Mcp;
using CalCalc.Server.Features.OpenFoodFacts;
using CalCalc.Server.Features.Recognition;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Health;

/// <summary>
/// <c>RecognitionEnabled</c>: Hermes is configured and this account may use it, so the client shows the camera button.
/// <c>OpenFoodFactsEnabled</c>: the Open Food Facts lookup by barcode is on.
/// <c>VoiceEntryEnabled</c>: this account may use the configured Hermes and MCP integration.
/// </summary>
public sealed record HealthView(string Status, int ApiVersion, string Database, bool RecognitionEnabled, bool OpenFoodFactsEnabled, bool VoiceEntryEnabled);

public static partial class HealthEndpoints
{
    /// <summary>
    /// <c>GET /api/health</c>: app and database status and whether label recognition is on.
    /// Excluded from the API version check, like <c>/api/health/hermes</c>.
    /// </summary>
    public static IEndpointRouteBuilder MapHealthEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        app.MapGet("/api/health", async (HttpContext context, HermesOptions hermes, OpenFoodFactsOptions openFoodFacts, McpOptions mcp) =>
        {
            var database = await CheckDatabaseAsync(context.RequestServices, context.RequestAborted);
            var db = context.RequestServices.GetRequiredService<CalCalcDbContext>();
            var user = context.User.Identity?.IsAuthenticated == true ? await AuthEndpoints.UserAsync(context, db) : null;
            var mayRecognize = user is { IsEnabled: true, PasswordHash: not null };
            return TypedResults.Ok(new HealthView("ok", ApiVersion.Current, database, mayRecognize && hermes.Enabled, openFoodFacts.IsOn,
                mayRecognize && hermes.Enabled && mcp.Enabled));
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
