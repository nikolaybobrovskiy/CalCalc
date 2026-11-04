using System.Text.Json;
using CalCalc.Server.Features.Foods;

namespace CalCalc.Server.Features.Recognition;

/// <summary>The unit of a spoken amount (design item 77).</summary>
public enum EntryTextUnit
{
    /// <summary>Grams.</summary>
    Grams,

    /// <summary>Millilitres; counted as grams one to one.</summary>
    Millilitres,

    /// <summary>A number of standard portions (pieces, packs).</summary>
    Portion,
}

/// <summary>One item of the model's answer: a food uid from a tool result or null, and the spoken amount.</summary>
public sealed record EntryTextProposal(Guid? FoodUid, string SpokenName, decimal? Amount, EntryTextUnit? Unit);

/// <summary>Result of <see cref="EntryTextValidator.Validate"/>: the items or the reason they were rejected.</summary>
public sealed record EntryTextValidation(IReadOnlyList<EntryTextProposal>? Items, string? Error)
{
    public bool IsValid => Items is not null;
}

/// <summary>
/// Checks the voice entry answer as strictly as <see cref="ProposalValidator"/> checks a label
/// reading. Accepted format: after trimming, exactly one JSON object, or a single fenced block
/// (<c>```json</c> or <c>```</c>) whose body is exactly one JSON object. Duplicate property names
/// are invalid; unknown properties are ignored. The object has <c>items</c>, an array of 1 to
/// <see cref="MaxItems"/> objects; each has <c>spokenName</c> (text, 1 to 200 characters),
/// <c>foodUid</c> (a GUID as text, or null), <c>amount</c> (a number above 0, or null) and
/// <c>unit</c> (<c>g</c>, <c>ml</c>, <c>portion</c>, or null; required with an amount). A unit
/// without an amount is dropped.
/// </summary>
public static class EntryTextValidator
{
    public const int MaxItems = 20;

    public static EntryTextValidation Validate(string? answer)
    {
        var text = (answer ?? "").Trim();

        var fence = ProposalValidator.FencedBlock().Match(text);
        if (fence.Success)
        {
            text = fence.Groups["body"].Value.Trim();
        }

        if (!text.StartsWith('{'))
        {
            return Invalid("The answer is not a single JSON object.");
        }

        JsonDocument document;
        try
        {
            // Parse rejects anything after the first value, so prose or a second object fails here.
            document = JsonDocument.Parse(text, ProposalValidator.DocumentOptions);
        }
        catch (JsonException)
        {
            return Invalid("The answer is not a single JSON object.");
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return Invalid("The answer is not a single JSON object.");
            }

            if (!root.TryGetProperty("items", out var items) || items.ValueKind != JsonValueKind.Array)
            {
                return Invalid("items is missing.");
            }

            var count = items.GetArrayLength();
            if (count == 0 || count > MaxItems)
            {
                return Invalid($"items must have 1 to {MaxItems} entries.");
            }

            var result = new List<EntryTextProposal>(count);
            foreach (var item in items.EnumerateArray())
            {
                var error = ValidateItem(item, out var proposal);
                if (error is not null)
                {
                    return Invalid(error);
                }

                result.Add(proposal!);
            }

            return new EntryTextValidation(result, null);
        }
    }

    private static string? ValidateItem(JsonElement item, out EntryTextProposal? proposal)
    {
        proposal = null;
        if (item.ValueKind != JsonValueKind.Object)
        {
            return "An item is not an object.";
        }

        if (!ProposalValidator.TryString(item, "spokenName", out var spokenName) || string.IsNullOrWhiteSpace(spokenName))
        {
            return "spokenName is missing.";
        }

        spokenName = spokenName.Trim();
        if (spokenName.Length > InputRules.MaxFoodNameLength)
        {
            return "spokenName is too long.";
        }

        if (!ProposalValidator.TryString(item, "foodUid", out var uidText))
        {
            return "foodUid must be text.";
        }

        Guid? foodUid = null;
        if (uidText is not null)
        {
            if (!Guid.TryParseExact(uidText.Trim(), "D", out var uid) || uid == Guid.Empty)
            {
                return "foodUid is not a uid.";
            }

            foodUid = uid;
        }

        if (!ProposalValidator.TryNumber(item, "amount", out var amount))
        {
            return "amount is not a number.";
        }

        if (amount is <= 0)
        {
            return "amount must be above 0.";
        }

        if (!ProposalValidator.TryString(item, "unit", out var unitText))
        {
            return "unit must be text.";
        }

        EntryTextUnit? unit;
        switch (unitText)
        {
            case null: unit = null; break;
            case "g": unit = EntryTextUnit.Grams; break;
            case "ml": unit = EntryTextUnit.Millilitres; break;
            case "portion": unit = EntryTextUnit.Portion; break;
            default: return "unit is not known.";
        }

        if (amount is not null && unit is null)
        {
            return "unit is missing.";
        }

        proposal = new EntryTextProposal(foodUid, spokenName, amount, amount is null ? null : unit);
        return null;
    }

    private static EntryTextValidation Invalid(string reason) => new(null, reason);
}
