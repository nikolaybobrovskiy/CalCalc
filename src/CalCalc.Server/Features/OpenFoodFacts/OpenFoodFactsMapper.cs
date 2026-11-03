using System.Globalization;
using System.Text.Json;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Foods;

namespace CalCalc.Server.Features.OpenFoodFacts;

/// <summary>Values for the create form. <c>Basis</c> is always <c>Per100g</c>; any other field may be null.</summary>
public sealed record OpenFoodFactsProposal(
    string? Name,
    string? Manufacturer,
    NutritionBasis Basis,
    decimal? Kcal,
    decimal? Protein,
    decimal? Fat,
    decimal? Carbs);

/// <summary>
/// Answer of <c>GET /api/barcodes/{barcode}/openfoodfacts</c>. <c>Barcode</c> is the normalised
/// requested code. <c>Missing</c> lists the proposal fields that are null. <c>Unit</c> is
/// <c>grams</c>, <c>volume</c> or <c>unknown</c>; only <c>grams</c> keeps the values.
/// </summary>
public sealed record OpenFoodFactsLookupView(
    string Barcode,
    OpenFoodFactsProposal Proposal,
    IReadOnlyList<string> Missing,
    bool KcalFromKj,
    string Unit);

/// <summary>Turns an Open Food Facts <c>product</c> object into a proposal (design item 67, mapping table).</summary>
public static class OpenFoodFactsMapper
{
    public const string Grams = "grams";
    public const string Volume = "volume";
    public const string Unknown = "unknown";

    private const decimal KjPerKcal = 4.184m;

    public static OpenFoodFactsLookupView Map(string barcode, JsonElement product)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(barcode);

        var name = FirstText(product, "product_name", "product_name_ru", "product_name_en", "generic_name");
        var manufacturer = Brand(product);
        var unit = Unit(product);

        decimal? kcal = null, protein = null, fat = null, carbs = null;
        var kcalFromKj = false;
        if (unit == Grams && product.TryGetProperty("nutriments", out var nutriments) && nutriments.ValueKind == JsonValueKind.Object)
        {
            kcal = Value(nutriments, "energy-kcal_100g", InputRules.MaxKcalPer100g, divideBy: null);
            if (kcal is null && !HasValue(nutriments, "energy-kcal_100g"))
            {
                var kj = HasValue(nutriments, "energy-kj_100g") ? "energy-kj_100g" : "energy_100g";
                kcal = Value(nutriments, kj, InputRules.MaxKcalPer100g, divideBy: KjPerKcal);
                kcalFromKj = kcal is not null;
            }

            protein = Value(nutriments, "proteins_100g", InputRules.MaxMacrosPer100g, divideBy: null);
            fat = Value(nutriments, "fat_100g", InputRules.MaxMacrosPer100g, divideBy: null);
            carbs = Value(nutriments, "carbohydrates_100g", InputRules.MaxMacrosPer100g, divideBy: null);
        }

        var missing = new List<string>();
        AddIfNull(missing, "name", name);
        AddIfNull(missing, "manufacturer", manufacturer);
        AddIfNull(missing, "kcal", kcal);
        AddIfNull(missing, "protein", protein);
        AddIfNull(missing, "fat", fat);
        AddIfNull(missing, "carbs", carbs);

        return new OpenFoodFactsLookupView(
            barcode,
            new OpenFoodFactsProposal(name, manufacturer, NutritionBasis.Per100g, kcal, protein, fat, carbs),
            missing,
            kcalFromKj,
            unit);
    }

    /// <summary><c>grams</c> for <c>g</c> or <c>kg</c>, <c>volume</c> for <c>ml</c>, <c>cl</c> or <c>l</c>, otherwise <c>unknown</c>.</summary>
    private static string Unit(JsonElement product)
    {
        var text = Text(product, "product_quantity_unit")?.ToLowerInvariant();
        return text switch
        {
            "g" or "kg" => Grams,
            "ml" or "cl" or "l" => Volume,
            _ => Unknown,
        };
    }

    /// <summary>The first field that has text after trimming and collapsing spaces, cut to 200 characters.</summary>
    private static string? FirstText(JsonElement product, params string[] names)
    {
        foreach (var name in names)
        {
            if (Text(product, name) is { } text)
            {
                return Cut(text);
            }
        }

        return null;
    }

    /// <summary>The first comma-separated item of <c>brands</c>, trimmed and cut to 200 characters.</summary>
    private static string? Brand(JsonElement product)
    {
        var brands = Text(product, "brands");
        if (brands is null)
        {
            return null;
        }

        var first = Collapse(brands.Split(',')[0]);
        return first.Length == 0 ? null : Cut(first);
    }

    /// <summary>A string field with spaces collapsed; null when it is missing, not a string or blank.</summary>
    private static string? Text(JsonElement value, string name)
    {
        if (!value.TryGetProperty(name, out var field) || field.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        var text = Collapse(field.GetString()!);
        return text.Length == 0 ? null : text;
    }

    private static string Collapse(string text) =>
        string.Join(' ', text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

    private static string Cut(string text) =>
        text.Length > InputRules.MaxFoodNameLength ? text[..InputRules.MaxFoodNameLength].TrimEnd() : text;

    private static bool HasValue(JsonElement nutriments, string name) =>
        nutriments.TryGetProperty(name, out var field) && field.ValueKind is JsonValueKind.Number or JsonValueKind.String;

    /// <summary>
    /// A number or numeric string, optionally divided, rounded to 1 decimal (away from zero). Null when
    /// missing, not a number, negative or above <paramref name="max"/>.
    /// </summary>
    private static decimal? Value(JsonElement nutriments, string name, decimal max, decimal? divideBy)
    {
        if (!nutriments.TryGetProperty(name, out var field))
        {
            return null;
        }

        decimal raw;
        switch (field.ValueKind)
        {
            case JsonValueKind.Number when field.TryGetDecimal(out var number):
                raw = number;
                break;
            case JsonValueKind.String when decimal.TryParse(
                field.GetString()!.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed):
                raw = parsed;
                break;
            default:
                return null;
        }

        // The range is checked before rounding, so 950.01 kcal or -0.01 g is not rounded into range.
        var value = divideBy is { } d ? raw / d : raw;
        return value < 0 || value > max ? null : Nutrition.Round(value);
    }

    private static void AddIfNull(List<string> missing, string name, object? value)
    {
        if (value is null)
        {
            missing.Add(name);
        }
    }
}
