using System.Diagnostics;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Auth;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Infrastructure;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Net.Http.Headers;

namespace CalCalc.Server.Features.Recognition;

/// <summary>Answer of <c>POST /api/recognitions</c>. Nothing is written to the database.</summary>
public sealed record RecognitionView(
    string CorrelationId,
    RecognitionProposal Proposal,
    int? ManufacturerId,
    IReadOnlyList<FoodSearchItem> Candidates);

/// <summary>Body of <c>POST /api/recognitions/by-name</c>: the food as the user typed it.</summary>
public sealed record EstimateRequest(string? Name, string? Manufacturer, string? Composition);

/// <summary>Answer of <c>POST /api/recognitions/by-name</c>. Nothing is written to the database.</summary>
public sealed record EstimateView(string CorrelationId, RecognitionProposal Proposal);

/// <summary>Answer of <c>GET /api/health/hermes</c>.</summary>
public sealed record HermesHealthView(bool Enabled, string Status, int? HttpStatus);

/// <summary>Allows one recognition at a time.</summary>
public sealed class RecognitionGate : IDisposable
{
    private readonly SemaphoreSlim _semaphore = new(1, 1);

    public bool TryEnter() => _semaphore.Wait(0);

    public void Exit() => _semaphore.Release();

    public void Dispose() => _semaphore.Dispose();
}

public static partial class RecognitionEndpoints
{
    public const string ImageField = "image";
    public const int CandidateCount = 5;

    public const string DisabledCategory = "recognition_disabled";
    public const string TooLargeCategory = "image_too_large";
    public const string UnsupportedImageCategory = "unsupported_image";
    public const string BusyCategory = "busy";
    public const string UnreadableCategory = "unreadable";
    public const string BadRequestCategory = "bad_request";

    public static IEndpointRouteBuilder MapRecognitionEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        // All enabled users use the same configured Hermes account. The agent's tools are
        // intentionally shared; this guard does not claim to sandbox upstream tool access.
        var recognition = app.MapGroup("/api/recognitions");
        recognition.AddEndpointFilter(RequireEnabledInferenceUserAsync);
        recognition.MapPost("", RecognizeAsync).DisableAntiforgery();
        recognition.MapPost("/by-name", EstimateByNameAsync);
        recognition.MapPost("/entry-text", EntryTextAsync);

        app.MapGet("/api/health/hermes", async (HermesOptions options, HermesClient client, CancellationToken cancellationToken) =>
        {
            if (!options.Enabled)
            {
                return TypedResults.Ok(new HermesHealthView(false, "disabled", null));
            }

            var health = await client.CheckHealthAsync(cancellationToken);
            return TypedResults.Ok(new HermesHealthView(true, health.Status, health.HttpStatus));
        }).AddEndpointFilter(RequireEnabledInferenceUserAsync);

        return app;
    }

    private static async ValueTask<object?> RequireEnabledInferenceUserAsync(EndpointFilterInvocationContext context, EndpointFilterDelegate next)
    {
        var http = context.HttpContext;
        var db = http.RequestServices.GetRequiredService<CalCalcDbContext>();
        var user = await AuthEndpoints.UserAsync(http, db);
        if (http.User.Identity?.IsAuthenticated != true
            || user is not { IsEnabled: true, PasswordHash: not null })
        {
            return Problem(StatusCodes.Status403Forbidden, "Forbidden",
                "AI recognition is not available for this account", DisabledCategory,
                Guid.NewGuid().ToString("N"));
        }

        // Neither request bodies nor the upstream health call run before this check.
        return await next(context);
    }

    /// <summary>
    /// Reads the photo, asks Hermes, validates the answer and looks up candidate foods.
    /// Order of checks: feature on (<c>404</c>), the upload (<c>400</c>, <c>413</c>, <c>415</c>),
    /// then the one-at-a-time gate (<c>429</c>), so an upload never holds the gate.
    /// </summary>
    private static async Task<IResult> RecognizeAsync(
        HttpContext context,
        HermesOptions options,
        RecognitionGate gate,
        HermesClient client,
        CalCalcDbContext db,
        FoodSearch search,
        ILoggerFactory loggerFactory)
    {
        var correlationId = Guid.NewGuid().ToString("N");
        var logger = loggerFactory.CreateLogger(typeof(RecognitionEndpoints));
        var cancellationToken = context.RequestAborted;

        if (!options.Enabled)
        {
            return Problem(StatusCodes.Status404NotFound, "Not found", "Label recognition is not configured.", DisabledCategory, correlationId);
        }

        var upload = await ReadImageAsync(context.Request, options.MaxImageBytes, cancellationToken);
        if (upload.Error is { } uploadError)
        {
            LogOutcome(logger, correlationId, 0, uploadError.Category);
            return Problem(uploadError.Status, uploadError.Title, uploadError.Detail, uploadError.Category, correlationId);
        }

        if (!gate.TryEnter())
        {
            LogOutcome(logger, correlationId, 0, BusyCategory);
            return Problem(StatusCodes.Status429TooManyRequests, "Busy", "Recognition already running.", BusyCategory, correlationId);
        }

        var stopwatch = Stopwatch.StartNew();
        HermesResult result;
        try
        {
            result = await client.RecognizeAsync(upload.Image!, upload.ContentType!, cancellationToken);
        }
        finally
        {
            // Released as soon as CalCalc stops waiting, whatever the outcome; the run in
            // Hermes may still be going on.
            gate.Exit();
        }

        var elapsed = (long)stopwatch.Elapsed.TotalMilliseconds;

        if (!result.Succeeded)
        {
            var category = HermesFailures.Category(result.Failure!.Value);
            LogOutcome(logger, correlationId, elapsed, category);
            return result.Failure == HermesFailure.Timeout
                ? Problem(StatusCodes.Status504GatewayTimeout, "Hermes timeout", "Hermes did not answer in time.", category, correlationId)
                : Problem(StatusCodes.Status502BadGateway, "Hermes error", FailureDetail(result.Failure.Value), category, correlationId);
        }

        var validation = ProposalValidator.Validate(result.Content);
        if (!validation.IsValid)
        {
            LogOutcome(logger, correlationId, elapsed, HermesFailures.InvalidResponse);
            return Problem(StatusCodes.Status502BadGateway, "Hermes error", "The answer was not a usable label reading.",
                HermesFailures.InvalidResponse, correlationId);
        }

        var proposal = validation.Proposal!;
        if (proposal.IsUnreadable)
        {
            LogOutcome(logger, correlationId, elapsed, UnreadableCategory);
            var unreadable = Problem(StatusCodes.Status422UnprocessableEntity, "Label not readable",
                "The nutrition values on the label could not be read.", UnreadableCategory, correlationId);
            unreadable.ProblemDetails.Extensions["reason"] = proposal.Reason;
            return unreadable;
        }

        int? manufacturerId = null;
        if (proposal.Manufacturer is { } manufacturerName)
        {
            var searchName = SearchText.Normalize(manufacturerName);
            manufacturerId = await db.Manufacturers.AsNoTracking()
                .Where(m => m.SearchName == searchName && !m.IsArchived)
                .Select(m => (int?)m.Id)
                .FirstOrDefaultAsync(cancellationToken);
        }

        var found = await search.SearchAsync(proposal.Name, FoodSearch.MaxLimit, cancellationToken);
        // Stable reorder: the matched manufacturer's foods first, search order kept in each group.
        var candidates = found
            .Where(f => manufacturerId is not null && f.ManufacturerId == manufacturerId)
            .Concat(found.Where(f => manufacturerId is null || f.ManufacturerId != manufacturerId))
            .Take(CandidateCount)
            .ToList();

        LogOutcome(logger, correlationId, elapsed, "ok");
        return TypedResults.Ok(new RecognitionView(correlationId, proposal, manufacturerId, candidates));
    }

    public const int MaxCompositionLength = 2000;

    /// <summary>
    /// Asks Hermes for typical nutrition values of the named food (design item 75). Order of
    /// checks: feature on (<c>404</c>), the body (<c>400</c>), then the shared one-at-a-time gate
    /// (<c>429</c>). Nothing is written to the database and the log line never holds the name.
    /// </summary>
    private static async Task<IResult> EstimateByNameAsync(
        HttpContext context,
        HermesOptions options,
        RecognitionGate gate,
        HermesClient client,
        ILoggerFactory loggerFactory)
    {
        var correlationId = Guid.NewGuid().ToString("N");
        var logger = loggerFactory.CreateLogger(typeof(RecognitionEndpoints));
        var cancellationToken = context.RequestAborted;

        if (!options.Enabled)
        {
            return Problem(StatusCodes.Status404NotFound, "Not found", "Label recognition is not configured.", DisabledCategory, correlationId);
        }

        EstimateRequest? body;
        try
        {
            body = await context.Request.ReadFromJsonAsync<EstimateRequest>(cancellationToken);
        }
        // Not JSON, wrong content type, or a value of the wrong type.
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or BadHttpRequestException
            && !cancellationToken.IsCancellationRequested)
        {
            body = null;
        }

        var name = body?.Name?.Trim() ?? "";
        var manufacturer = Optional(body?.Manufacturer);
        var composition = Optional(body?.Composition);
        string? invalid = name.Length == 0 ? "Enter the food name."
            : name.Length > InputRules.MaxFoodNameLength ? $"The name is longer than {InputRules.MaxFoodNameLength} characters."
            : manufacturer?.Length > InputRules.MaxFoodNameLength ? $"The manufacturer is longer than {InputRules.MaxFoodNameLength} characters."
            : composition?.Length > MaxCompositionLength ? $"The composition is longer than {MaxCompositionLength} characters."
            : null;
        if (body is null || invalid is not null)
        {
            LogEstimate(logger, correlationId, 0, BadRequestCategory);
            return Problem(StatusCodes.Status400BadRequest, "Bad request",
                invalid ?? "Send a JSON object with the field 'name'.", BadRequestCategory, correlationId);
        }

        if (!gate.TryEnter())
        {
            LogEstimate(logger, correlationId, 0, BusyCategory);
            return Problem(StatusCodes.Status429TooManyRequests, "Busy", "Recognition already running.", BusyCategory, correlationId);
        }

        var stopwatch = Stopwatch.StartNew();
        HermesResult result;
        try
        {
            result = await client.EstimateAsync(EstimatePrompt.User(name, manufacturer, composition), cancellationToken);
        }
        finally
        {
            gate.Exit();
        }

        var elapsed = (long)stopwatch.Elapsed.TotalMilliseconds;

        if (!result.Succeeded)
        {
            var category = HermesFailures.Category(result.Failure!.Value);
            LogEstimate(logger, correlationId, elapsed, category);
            return result.Failure == HermesFailure.Timeout
                ? Problem(StatusCodes.Status504GatewayTimeout, "Hermes timeout", "Hermes did not answer in time.", category, correlationId)
                : Problem(StatusCodes.Status502BadGateway, "Hermes error", FailureDetail(result.Failure.Value), category, correlationId);
        }

        var validation = ProposalValidator.Validate(result.Content);
        if (!validation.IsValid)
        {
            LogEstimate(logger, correlationId, elapsed, HermesFailures.InvalidResponse);
            return Problem(StatusCodes.Status502BadGateway, "Hermes error", "The answer was not a usable estimate.",
                HermesFailures.InvalidResponse, correlationId);
        }

        var proposal = validation.Proposal!;
        if (proposal.IsUnreadable)
        {
            LogEstimate(logger, correlationId, elapsed, UnreadableCategory);
            var unreadable = Problem(StatusCodes.Status422UnprocessableEntity, "No estimate",
                "The nutrition values could not be estimated from the name.", UnreadableCategory, correlationId);
            unreadable.ProblemDetails.Extensions["reason"] = proposal.Reason;
            return unreadable;
        }

        LogEstimate(logger, correlationId, elapsed, "ok");
        return TypedResults.Ok(new EstimateView(correlationId, proposal));
    }

    private static string? Optional(string? value) => string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    private sealed record UploadError(int Status, string Title, string Detail, string Category);

    private sealed record Upload(byte[]? Image, string? ContentType, UploadError? Error);

    /// <summary>
    /// Reads the multipart field <c>image</c> into memory, at most <paramref name="maxBytes"/>
    /// (no <c>IFormFile</c>, so nothing goes to disk), and checks its first bytes.
    /// </summary>
    private static async Task<Upload> ReadImageAsync(HttpRequest request, int maxBytes, CancellationToken cancellationToken)
    {
        static Upload Fail(int status, string title, string detail, string category) =>
            new(null, null, new UploadError(status, title, detail, category));

        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var mediaType)
            || !mediaType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase)
            // RFC 2046 limits a boundary to 70 characters; MultipartReader rejects longer ones.
            || HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value is not { Length: > 0 and <= 70 } boundary)
        {
            return Fail(StatusCodes.Status400BadRequest, "Bad request", "Send the photo as the multipart form field 'image'.", BadRequestCategory);
        }

        var reader = new MultipartReader(boundary, request.Body);
        try
        {
            while (await reader.ReadNextSectionAsync(cancellationToken) is { } section)
            {
                if (!ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var disposition)
                    || !disposition.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase)
                    || !string.Equals(HeaderUtilities.RemoveQuotes(disposition.Name).Value, ImageField, StringComparison.Ordinal))
                {
                    continue;
                }

                using var buffer = new MemoryStream();
                var chunk = new byte[81920];
                int read;
                while ((read = await section.Body.ReadAsync(chunk, cancellationToken)) > 0)
                {
                    if (buffer.Length + read > maxBytes)
                    {
                        return Fail(StatusCodes.Status413PayloadTooLarge, "Image too large",
                            $"The photo is larger than {maxBytes} bytes.", TooLargeCategory);
                    }

                    buffer.Write(chunk, 0, read);
                }

                var image = buffer.ToArray();
                var contentType = ImageFormat(image);
                return contentType is null
                    ? Fail(StatusCodes.Status415UnsupportedMediaType, "Unsupported image", "Only JPEG, PNG and WebP photos are accepted.", UnsupportedImageCategory)
                    : new Upload(image, contentType, null);
            }
        }
        // A malformed or truncated body: InvalidDataException from the reader, IOException
        // when the body ends early.
        catch (Exception ex) when (ex is InvalidDataException or IOException && !cancellationToken.IsCancellationRequested)
        {
            return Fail(StatusCodes.Status400BadRequest, "Bad request", "The multipart body could not be read.", BadRequestCategory);
        }

        return Fail(StatusCodes.Status400BadRequest, "Bad request", "The form field 'image' is missing.", BadRequestCategory);
    }

    /// <summary>The image type from the file's first bytes: JPEG, PNG or WebP; null for anything else.</summary>
    public static string? ImageFormat(ReadOnlySpan<byte> data)
    {
        if (data.Length >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF)
        {
            return "image/jpeg";
        }

        if (data.StartsWith((ReadOnlySpan<byte>)[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
        {
            return "image/png";
        }

        if (data.Length >= 12 && data[..4].SequenceEqual("RIFF"u8) && data[8..12].SequenceEqual("WEBP"u8))
        {
            return "image/webp";
        }

        return null;
    }

    private static string FailureDetail(HermesFailure failure) => failure switch
    {
        HermesFailure.Unreachable => "Hermes could not be reached.",
        HermesFailure.UpstreamError => "Hermes answered with an error.",
        _ => "Hermes did not return a complete answer.",
    };

    private static ProblemHttpResult Problem(int status, string title, string detail, string category, string correlationId) =>
        TypedResults.Problem(
            detail: detail,
            statusCode: status,
            title: title,
            extensions: new Dictionary<string, object?> { ["category"] = category, ["correlationId"] = correlationId });

    [LoggerMessage(Level = LogLevel.Information, Message = "Recognition {CorrelationId} finished in {ElapsedMs} ms: {Outcome}")]
    private static partial void LogOutcome(ILogger logger, string correlationId, long elapsedMs, string outcome);

    [LoggerMessage(Level = LogLevel.Information, Message = "Estimate by name {CorrelationId} finished in {ElapsedMs} ms: {Outcome}")]
    private static partial void LogEstimate(ILogger logger, string correlationId, long elapsedMs, string outcome);
}
