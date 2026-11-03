using System.Diagnostics;
using CalCalc.Server.Domain;
using CalCalc.Server.Infrastructure;
using Microsoft.AspNetCore.Http.HttpResults;

namespace CalCalc.Server.Features.OpenFoodFacts;

/// <summary>
/// CalCalc's own limit on calls to Open Food Facts: at most <see cref="MaxCalls"/> in any
/// <see cref="Window"/>, below Open Food Facts' 15 product reads per minute. It keeps the times of
/// the recent calls (a rolling log, not a fixed window, so no burst can pass at a window edge).
/// </summary>
public sealed class OpenFoodFactsRateLimit(TimeProvider time)
{
    public const int MaxCalls = 10;

    public static readonly TimeSpan Window = TimeSpan.FromSeconds(60);

    private readonly Queue<DateTimeOffset> _calls = new();
    private readonly Lock _lock = new();

    /// <summary>Records a call and returns true when fewer than <see cref="MaxCalls"/> were made in the last minute.</summary>
    public bool TryAcquire()
    {
        lock (_lock)
        {
            var now = time.GetUtcNow();
            while (_calls.Count > 0 && now - _calls.Peek() >= Window)
            {
                _calls.Dequeue();
            }

            if (_calls.Count >= MaxCalls)
            {
                return false;
            }

            _calls.Enqueue(now);
            return true;
        }
    }
}

public static partial class OpenFoodFactsEndpoints
{
    public const string DisabledCategory = "disabled";

    public static IEndpointRouteBuilder MapOpenFoodFactsEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        app.MapGet("/api/barcodes/{barcode}/openfoodfacts", LookUpAsync);
        return app;
    }

    /// <summary>
    /// Looks up one product by barcode and answers a proposal for the create form; nothing is
    /// written. Order: the code (<c>400</c>), the feature switch (<c>404 disabled</c>), the own rate
    /// limit (<c>429</c>), then the call. Logs only the correlation id, duration and category, never
    /// the barcode or the product.
    /// </summary>
    private static async Task<IResult> LookUpAsync(
        string barcode,
        OpenFoodFactsOptions options,
        OpenFoodFactsRateLimit rateLimit,
        OpenFoodFactsClient client,
        ILoggerFactory loggerFactory,
        CancellationToken cancellationToken)
    {
        var correlationId = Guid.NewGuid().ToString("N");
        var logger = loggerFactory.CreateLogger(typeof(OpenFoodFactsEndpoints));

        var normalized = Barcode.Normalize(barcode);
        if (normalized.Code is not { } code)
        {
            return ApiErrors.Validation("barcode", normalized.Message ?? Barcode.LengthMessage);
        }

        if (!options.IsOn)
        {
            LogOutcome(logger, correlationId, 0, DisabledCategory);
            return Problem(StatusCodes.Status404NotFound, "Not found", "The Open Food Facts lookup is off.", DisabledCategory, correlationId);
        }

        if (!rateLimit.TryAcquire())
        {
            LogOutcome(logger, correlationId, 0, OpenFoodFactsFailures.RateLimited);
            return RateLimited(correlationId);
        }

        var stopwatch = Stopwatch.StartNew();
        var result = await client.GetProductAsync(code, cancellationToken);
        var elapsed = (long)stopwatch.Elapsed.TotalMilliseconds;

        if (!result.Succeeded)
        {
            var failure = result.Failure!.Value;
            var category = OpenFoodFactsFailures.Category(failure);
            LogOutcome(logger, correlationId, elapsed, category);
            return failure switch
            {
                OpenFoodFactsFailure.NotFound => Problem(StatusCodes.Status404NotFound, "Not found",
                    "Open Food Facts doesn't have this product.", category, correlationId),
                OpenFoodFactsFailure.RateLimited => RateLimited(correlationId),
                OpenFoodFactsFailure.Timeout => Problem(StatusCodes.Status504GatewayTimeout, "Open Food Facts timeout",
                    "Open Food Facts did not answer in time.", category, correlationId),
                OpenFoodFactsFailure.Unreachable => Problem(StatusCodes.Status502BadGateway, "Open Food Facts error",
                    "Open Food Facts could not be reached.", category, correlationId),
                OpenFoodFactsFailure.UpstreamError => Problem(StatusCodes.Status502BadGateway, "Open Food Facts error",
                    "Open Food Facts answered with an error.", category, correlationId),
                _ => Problem(StatusCodes.Status502BadGateway, "Open Food Facts error",
                    "Open Food Facts did not return a usable answer.", category, correlationId),
            };
        }

        LogOutcome(logger, correlationId, elapsed, "ok");
        return TypedResults.Ok(OpenFoodFactsMapper.Map(code, result.Product.Value));
    }

    private static ProblemHttpResult RateLimited(string correlationId) =>
        Problem(StatusCodes.Status429TooManyRequests, "Too many lookups", "Too many Open Food Facts lookups; try again in a minute.",
            OpenFoodFactsFailures.RateLimited, correlationId);

    private static ProblemHttpResult Problem(int status, string title, string detail, string category, string correlationId) =>
        TypedResults.Problem(
            detail: detail,
            statusCode: status,
            title: title,
            extensions: new Dictionary<string, object?> { ["category"] = category, ["correlationId"] = correlationId });

    [LoggerMessage(Level = LogLevel.Information, Message = "Open Food Facts lookup {CorrelationId} finished in {ElapsedMs} ms: {Outcome}")]
    private static partial void LogOutcome(ILogger logger, string correlationId, long elapsedMs, string outcome);
}
