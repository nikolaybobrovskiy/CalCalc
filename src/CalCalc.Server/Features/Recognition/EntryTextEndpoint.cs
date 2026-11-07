using System.Diagnostics;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Features.Mcp;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Recognition;

/// <summary>Body of <c>POST /api/recognitions/entry-text</c>: the spoken text and the day being viewed.</summary>
public sealed record EntryTextRequest(string? Text, DateOnly? Date);

/// <summary>
/// One matched item, in the shape of the add form's new entry (design item 77): the food and an
/// amount by the entry amount rules. <c>Grams</c> and <c>PortionFraction</c> are both null when the
/// amount could not be used; <c>Totals</c> is then null too.
/// </summary>
public sealed record EntryTextItemView(
    string SpokenName,
    Guid FoodUid,
    string Name,
    string? ManufacturerName,
    NutritionBasis Basis,
    decimal? StandardPortionGrams,
    decimal? Grams,
    decimal? PortionFraction,
    bool MlAsGrams,
    NutritionValues? Totals);

/// <summary>Answer of <c>POST /api/recognitions/entry-text</c>. Nothing is written to the database.</summary>
public sealed record EntryTextView(string CorrelationId, IReadOnlyList<EntryTextItemView> Items, IReadOnlyList<string> NotFound);

/// <summary>Turns a spoken amount into the add form's amount for one food (design item 77).</summary>
public static class EntryTextAmounts
{
    /// <summary>
    /// Grams and portion fraction for the food, as the add form keeps them: a per-portion food
    /// takes a fraction; a per-100 g food takes grams, or a fraction with its grams when the amount
    /// is in portions. Both null when there is no amount, when a portion count has no standard
    /// portion weight to go by (or grams have no weight to turn into portions), or when the result
    /// is outside the entry rules (more than 0 and at most 5000 g, at most 10 portions).
    /// </summary>
    public static (decimal? Grams, decimal? Fraction) For(Food food, decimal? amount, EntryTextUnit? unit)
    {
        ArgumentNullException.ThrowIfNull(food);
        if (amount is not { } value || unit is null)
        {
            return (null, null);
        }

        var portionGrams = food.StandardPortionGrams is > 0 ? food.StandardPortionGrams : null;
        if (unit == EntryTextUnit.Portion)
        {
            if (food.Basis == NutritionBasis.PerPortion)
            {
                return FractionFits(food, value) ? (null, value) : (null, null);
            }

            return portionGrams is not null && FractionFits(food, value)
                ? (Nutrition.GramsFromFraction(food, value), value)
                : (null, null);
        }

        // Grams, or millilitres counted as grams.
        // An amount over the gram limit can't fit as grams or as portions of any weight; it is
        // dropped here, before a division by a small portion weight could overflow.
        if (value > InputRules.MaxGrams)
        {
            return (null, null);
        }

        if (food.Basis == NutritionBasis.Per100g)
        {
            var grams = Nutrition.Round(value);
            return GramsFit(grams) ? (grams, null) : (null, null);
        }

        if (portionGrams is not { } weight)
        {
            return (null, null);
        }

        var fraction = Math.Round(value / weight, 2, MidpointRounding.AwayFromZero);
        return FractionFits(food, fraction) ? (null, fraction) : (null, null);
    }

    /// <summary>Totals for the amount, by the entry rules; null without an amount.</summary>
    public static NutritionValues? Totals(Food food, decimal? grams, decimal? fraction)
    {
        ArgumentNullException.ThrowIfNull(food);
        if (Nutrition.IsPortionOnly(food))
        {
            return fraction is { } f ? Nutrition.ForPortionFraction(Nutrition.OnePortion(food), f) : null;
        }

        var amountGrams = fraction is { } portions ? Nutrition.GramsFromFraction(food, portions) : grams;
        return amountGrams is { } g ? Nutrition.ForEntry(Nutrition.Per100g(food), g) : null;
    }

    private static bool GramsFit(decimal grams) => grams > 0 && grams <= InputRules.MaxGrams;

    private static bool FractionFits(Food food, decimal fraction)
    {
        if (fraction <= 0 || fraction > InputRules.MaxPortionFraction)
        {
            return false;
        }

        // With a weight, the grams the fraction stands for must fit too.
        return food.StandardPortionGrams is not > 0 || GramsFit(Nutrition.GramsFromFraction(food, fraction));
    }
}

public static partial class RecognitionEndpoints
{
    public const int MaxEntryTextLength = 1000;

    /// <summary>
    /// Voice entry (design item 77): Hermes turns the spoken text into items, finding the foods
    /// with the CalCalc MCP tools; the server checks every food uid and converts the amounts.
    /// Order of checks: feature on (Hermes and <c>Mcp:Token</c>, <c>404</c>), the body
    /// (<c>400</c>), then the shared one-at-a-time gate (<c>429</c>). Nothing is written to the
    /// database; the log line never holds the text or food names.
    /// </summary>
    private static async Task<IResult> EntryTextAsync(
        HttpContext context,
        HermesOptions options,
        McpOptions mcp,
        RecognitionGate gate,
        HermesClient client,
        CalCalcDbContext db,
        ILoggerFactory loggerFactory)
    {
        var correlationId = Guid.NewGuid().ToString("N");
        var logger = loggerFactory.CreateLogger(typeof(RecognitionEndpoints));
        var cancellationToken = context.RequestAborted;

        if (!options.Enabled || !mcp.Enabled)
        {
            return Problem(StatusCodes.Status404NotFound, "Not found", "Voice entry is not configured.", DisabledCategory, correlationId);
        }

        EntryTextRequest? body;
        try
        {
            body = await context.Request.ReadFromJsonAsync<EntryTextRequest>(cancellationToken);
        }
        // Not JSON, wrong content type, or a value of the wrong type.
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or BadHttpRequestException
            && !cancellationToken.IsCancellationRequested)
        {
            body = null;
        }

        var text = body?.Text?.Trim() ?? "";
        string? invalid = text.Length == 0 ? "Say or type what you ate."
            : text.Length > MaxEntryTextLength ? $"The text is longer than {MaxEntryTextLength} characters."
            : null;
        if (body is null || invalid is not null)
        {
            LogEntryText(logger, correlationId, 0, BadRequestCategory, 0, 0);
            return Problem(StatusCodes.Status400BadRequest, "Bad request",
                invalid ?? "Send a JSON object with the field 'text'.", BadRequestCategory, correlationId);
        }

        if (!gate.TryEnter())
        {
            LogEntryText(logger, correlationId, 0, BusyCategory, 0, 0);
            return Problem(StatusCodes.Status429TooManyRequests, "Busy", "Recognition already running.", BusyCategory, correlationId);
        }

        var date = body.Date ?? DateOnly.FromDateTime(DateTime.Now);
        var stopwatch = Stopwatch.StartNew();
        HermesResult result;
        try
        {
            // Use the authenticated caller's filtered DB history even though the Hermes
            // connection and its tool access are shared. Bound the date window and size.
            var from = DateOnly.FromDayNumber(Math.Max(0, date.DayNumber - 7));
            var history = await db.Entries.AsNoTracking()
                .Where(e => e.Kind == EntryKind.Food && e.Food != null && e.Date >= from && e.Date < date)
                .OrderByDescending(e => e.Date).ThenByDescending(e => e.LoggedAt)
                .Take(200)
                .Select(e => new McpEntry(e.Date, e.LoggedAt, e.Food!.Uid, e.FoodName, e.Grams, e.PortionFraction, e.Kcal))
                .ToListAsync(cancellationToken);
            result = await client.EntryTextAsync(EntryTextPrompt.User(text, date, history), cancellationToken);
        }
        finally
        {
            gate.Exit();
        }

        var elapsed = (long)stopwatch.Elapsed.TotalMilliseconds;

        if (!result.Succeeded)
        {
            var category = HermesFailures.Category(result.Failure!.Value);
            LogEntryText(logger, correlationId, elapsed, category, 0, 0);
            return result.Failure == HermesFailure.Timeout
                ? Problem(StatusCodes.Status504GatewayTimeout, "Hermes timeout", "Hermes did not answer in time.", category, correlationId)
                : Problem(StatusCodes.Status502BadGateway, "Hermes error", FailureDetail(result.Failure.Value), category, correlationId);
        }

        var validation = EntryTextValidator.Validate(result.Content);
        if (!validation.IsValid)
        {
            LogEntryText(logger, correlationId, elapsed, HermesFailures.InvalidResponse, 0, 0);
            return Problem(StatusCodes.Status502BadGateway, "Hermes error", "The answer was not a usable list of entries.",
                HermesFailures.InvalidResponse, correlationId);
        }

        // Every uid must be an existing food that is not archived; anything else is not found.
        var uids = validation.Items!.Where(i => i.FoodUid is not null).Select(i => i.FoodUid!.Value).Distinct().ToList();
        var foods = await db.Foods.AsNoTracking()
            .Where(f => uids.Contains(f.Uid) && !f.IsArchived)
            .Include(f => f.Manufacturer)
            .ToDictionaryAsync(f => f.Uid, cancellationToken);

        var items = new List<EntryTextItemView>();
        var notFound = new List<string>();
        foreach (var proposal in validation.Items!)
        {
            if (proposal.FoodUid is not { } uid || !foods.TryGetValue(uid, out var food))
            {
                notFound.Add(proposal.SpokenName);
                continue;
            }

            var (grams, fraction) = EntryTextAmounts.For(food, proposal.Amount, proposal.Unit);
            items.Add(new EntryTextItemView(
                proposal.SpokenName,
                food.Uid,
                food.Name,
                food.Manufacturer?.Name,
                food.Basis,
                food.StandardPortionGrams,
                grams,
                fraction,
                // Only an amount that was kept is "ml counted as g".
                proposal.Unit == EntryTextUnit.Millilitres && (grams is not null || fraction is not null),
                EntryTextAmounts.Totals(food, grams, fraction)));
        }

        LogEntryText(logger, correlationId, elapsed, "ok", items.Count, notFound.Count);
        return TypedResults.Ok(new EntryTextView(correlationId, items, notFound));
    }

    [LoggerMessage(Level = LogLevel.Information,
        Message = "Entry text {CorrelationId} finished in {ElapsedMs} ms: {Outcome}, {Matched} matched, {NotFound} not found")]
    private static partial void LogEntryText(ILogger logger, string correlationId, long elapsedMs, string outcome, int matched, int notFound);
}
