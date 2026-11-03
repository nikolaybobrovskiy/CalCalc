using System.Text.Json;
using System.Text.RegularExpressions;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Infrastructure;

namespace CalCalc.Server.Features.Recognition;

/// <summary>Result of <see cref="ProposalValidator.Validate"/>: a proposal or the reason it was rejected.</summary>
public sealed record ProposalValidation(RecognitionProposal? Proposal, string? Error)
{
    public bool IsValid => Proposal is not null;

    public static ProposalValidation Valid(RecognitionProposal proposal) => new(proposal, null);

    public static ProposalValidation Invalid(string reason) => new(null, reason);
}

/// <summary>
/// Checks the model's answer. Accepted format: after trimming, either exactly one JSON object,
/// or a single fenced block (<c>```json</c> or <c>```</c>) whose body is exactly one JSON
/// object. Duplicate property names and unknown <c>kind</c> values are invalid; unknown
/// properties are ignored. Values follow the <see cref="FoodInput"/> rules.
/// </summary>
public static partial class ProposalValidator
{
    private static readonly JsonDocumentOptions DocumentOptions = new()
    {
        AllowDuplicateProperties = false,
        CommentHandling = JsonCommentHandling.Disallow,
        AllowTrailingCommas = false,
    };

    public static ProposalValidation Validate(string? answer)
    {
        var text = (answer ?? "").Trim();

        var fence = FencedBlock().Match(text);
        if (fence.Success)
        {
            text = fence.Groups["body"].Value.Trim();
        }

        if (!text.StartsWith('{'))
        {
            return ProposalValidation.Invalid("The answer is not a single JSON object.");
        }

        JsonDocument document;
        try
        {
            // Parse rejects anything after the first value, so prose or a second object fails here.
            document = JsonDocument.Parse(text, DocumentOptions);
        }
        catch (JsonException)
        {
            return ProposalValidation.Invalid("The answer is not a single JSON object.");
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return ProposalValidation.Invalid("The answer is not a single JSON object.");
            }

            if (!TryString(root, "kind", out var kind) || kind is null)
            {
                return ProposalValidation.Invalid("kind is missing.");
            }

            return kind switch
            {
                RecognitionProposal.UnreadableKind => ValidateUnreadable(root),
                RecognitionProposal.LabelKind => ValidateLabel(root),
                _ => ProposalValidation.Invalid("kind is not known."),
            };
        }
    }

    private static ProposalValidation ValidateUnreadable(JsonElement root)
    {
        // Other fields are ignored; a reason of the wrong type is dropped rather than failing.
        TryString(root, "reason", out var reason);
        return ProposalValidation.Valid(new RecognitionProposal(
            RecognitionProposal.UnreadableKind, null, null, null, null, null, null, null, null, null,
            string.IsNullOrWhiteSpace(reason) ? null : reason.Trim()));
    }

    private static ProposalValidation ValidateLabel(JsonElement root)
    {
        if (!TryString(root, "name", out var name) || string.IsNullOrWhiteSpace(name))
        {
            return ProposalValidation.Invalid("name is missing.");
        }

        if (!TryString(root, "basis", out var basisText) || basisText is null)
        {
            return ProposalValidation.Invalid("basis is missing.");
        }

        NutritionBasis basis;
        switch (basisText)
        {
            case nameof(NutritionBasis.Per100g):
                basis = NutritionBasis.Per100g;
                break;
            case nameof(NutritionBasis.PerPortion):
                basis = NutritionBasis.PerPortion;
                break;
            default:
                return ProposalValidation.Invalid("basis is not known.");
        }

        decimal? kcal = null, protein = null, fat = null, carbs = null, portionGrams = null;
        foreach (var (field, required) in new[] { ("kcal", true), ("protein", true), ("fat", true), ("carbs", true), ("portionGrams", false) })
        {
            if (!TryNumber(root, field, out var value))
            {
                return ProposalValidation.Invalid($"{field} is not a number.");
            }

            if (value is null && required)
            {
                return ProposalValidation.Invalid($"{field} is missing.");
            }

            switch (field)
            {
                case "kcal": kcal = value; break;
                case "protein": protein = value; break;
                case "fat": fat = value; break;
                case "carbs": carbs = value; break;
                default: portionGrams = value; break;
            }
        }

        if (basis == NutritionBasis.PerPortion && portionGrams is null)
        {
            return ProposalValidation.Invalid("portionGrams is required for a per-portion label.");
        }

        if (!TryString(root, "manufacturer", out var manufacturer) || !TryString(root, "composition", out var composition))
        {
            return ProposalValidation.Invalid("manufacturer and composition must be text.");
        }

        name = name.Trim();
        manufacturer = string.IsNullOrWhiteSpace(manufacturer) ? null : manufacturer.Trim();
        composition = string.IsNullOrWhiteSpace(composition) ? null : composition.Trim();

        // The same rules as a food the user types in (design item 16a).
        var errors = new ValidationErrors();
        new FoodInput(name, null, basis, kcal, protein, fat, carbs, portionGrams, false, FoodSource.Label, []).Validate(errors);
        if (manufacturer is not null)
        {
            InputRules.Name(errors, "manufacturer", manufacturer, InputRules.MaxFoodNameLength);
        }

        if (errors.HasErrors)
        {
            return ProposalValidation.Invalid("Values out of range: " + string.Join(", ", errors.ToDictionary().Keys) + ".");
        }

        return ProposalValidation.Valid(new RecognitionProposal(
            RecognitionProposal.LabelKind, name, basis, kcal, protein, fat, carbs, portionGrams, manufacturer, composition, null));
    }

    /// <summary>False when the property is present with a type other than string or null.</summary>
    private static bool TryString(JsonElement root, string property, out string? value)
    {
        value = null;
        if (!root.TryGetProperty(property, out var element) || element.ValueKind == JsonValueKind.Null)
        {
            return true;
        }

        if (element.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        value = element.GetString();
        return true;
    }

    /// <summary>False when the property is present with a type other than number or null, or does not fit a decimal.</summary>
    private static bool TryNumber(JsonElement root, string property, out decimal? value)
    {
        value = null;
        if (!root.TryGetProperty(property, out var element) || element.ValueKind == JsonValueKind.Null)
        {
            return true;
        }

        if (element.ValueKind != JsonValueKind.Number || !element.TryGetDecimal(out var number))
        {
            return false;
        }

        value = number;
        return true;
    }

    /// <summary>The whole answer is one fenced block: <c>```json</c> or <c>```</c>, a line break, the body, <c>```</c>.</summary>
    [GeneratedRegex(@"\A```(?:json)?[ \t]*\r?\n(?<body>.*?)\r?\n?```\z", RegexOptions.Singleline | RegexOptions.CultureInvariant)]
    private static partial Regex FencedBlock();
}
