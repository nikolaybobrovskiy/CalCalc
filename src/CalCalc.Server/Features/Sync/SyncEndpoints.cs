namespace CalCalc.Server.Features.Sync;

/// <summary>Minimal API group <c>/api/sync</c>: pull and push for the device copies.</summary>
public static class SyncEndpoints
{
    public static IEndpointRouteBuilder MapSyncEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        var group = app.MapGroup("/api/sync");
        // Query values are read as text so a bad value becomes a field error, not a bare binding failure.
        group.MapGet("/pull", SyncPull.PullAsync);
        group.MapPost("/push", SyncPush.PushAsync);
        return app;
    }
}
