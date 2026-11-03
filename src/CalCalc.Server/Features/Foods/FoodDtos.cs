using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Infrastructure;

namespace CalCalc.Server.Features.Foods;

/// <summary>A named amount of a food. <c>Id</c> is null for a new portion.</summary>
public sealed record PortionDto(int? Id, string? Name, decimal? Grams);

/// <summary>One search result: the food as printed, with its manufacturer (id and name), portions and barcode.</summary>
public sealed record FoodSearchItem(
    int Id,
    string Name,
    int? ManufacturerId,
    string? ManufacturerName,
    bool IsFavorite,
    NutritionBasis Basis,
    decimal Kcal,
    decimal Protein,
    decimal Fat,
    decimal Carbs,
    decimal? StandardPortionGrams,
    IReadOnlyList<PortionDto> Portions,
    string? Barcode);

/// <summary>A food: the <see cref="FoodSearchItem"/> fields plus <c>Source</c> and <c>IsArchived</c>.</summary>
public sealed record FoodView(
    int Id,
    string Name,
    int? ManufacturerId,
    string? ManufacturerName,
    bool IsFavorite,
    NutritionBasis Basis,
    decimal Kcal,
    decimal Protein,
    decimal Fat,
    decimal Carbs,
    decimal? StandardPortionGrams,
    IReadOnlyList<PortionDto> Portions,
    FoodSource Source,
    bool IsArchived,
    string? Barcode);

/// <summary>
/// Food create and update body. Required values are nullable here so a missing value is
/// reported as a field error instead of silently becoming zero.
/// </summary>
public sealed record FoodInput(
    string? Name,
    int? ManufacturerId,
    NutritionBasis? Basis,
    decimal? Kcal,
    decimal? Protein,
    decimal? Fat,
    decimal? Carbs,
    decimal? StandardPortionGrams,
    bool IsFavorite,
    FoodSource? Source,
    IReadOnlyList<PortionDto>? Portions,
    string? Barcode = null)
{
    /// <summary>The barcode in its stored form (see <see cref="Domain.Barcode.Normalize"/>); null when none is sent or it is not valid.</summary>
    public string? NormalizedBarcode => Domain.Barcode.Normalize(Barcode).Code;

    /// <summary>
    /// Checks the rules of design item 16a that need no database. Keys are prefixed with
    /// <paramref name="prefix"/> (for example <c>newFood.</c>).
    /// </summary>
    public void Validate(ValidationErrors errors, string prefix = "")
    {
        ArgumentNullException.ThrowIfNull(errors);

        InputRules.Name(errors, prefix + "name", Name, InputRules.MaxFoodNameLength);

        if (Domain.Barcode.Normalize(Barcode).Message is { } barcodeError)
        {
            errors.Add(prefix + "barcode", barcodeError);
        }

        // The JSON converter only reads single member names; the value is checked here as
        // well so the rule does not depend on how the input was built.
        if (Basis is null)
        {
            errors.Add(prefix + "basis", "Required.");
        }
        else if (!Enum.IsDefined(Basis.Value))
        {
            errors.Add(prefix + "basis", "The value is not valid.");
        }

        if (Source is null)
        {
            errors.Add(prefix + "source", "Required.");
        }
        else if (!Enum.IsDefined(Source.Value))
        {
            errors.Add(prefix + "source", "The value is not valid.");
        }

        var valuesValid = true;
        valuesValid &= InputRules.NutritionValue(errors, prefix + "kcal", Kcal);
        valuesValid &= InputRules.NutritionValue(errors, prefix + "protein", Protein);
        valuesValid &= InputRules.NutritionValue(errors, prefix + "fat", Fat);
        valuesValid &= InputRules.NutritionValue(errors, prefix + "carbs", Carbs);

        var portionValid = true;
        // A per-portion food may have no weight: its nutrition for one portion is enough.
        if (StandardPortionGrams is { } portionGrams)
        {
            portionValid = InputRules.Grams(errors, prefix + "standardPortionGrams", portionGrams);
        }

        // The kcal and protein + fat + carbs limits apply to the per-100 g equivalent. A
        // per-portion food without a weight has no per-100 g equivalent, so they are not checked.
        if (valuesValid && portionValid && Basis is { } basis && Enum.IsDefined(basis)
            && (basis == NutritionBasis.Per100g || StandardPortionGrams is not null))
        {
            CheckPer100gLimits(errors, prefix, basis);
        }

        if (Portions is not null)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            for (var i = 0; i < Portions.Count; i++)
            {
                var key = $"{prefix}portions[{i}]";
                var portion = Portions[i];
                if (portion is null)
                {
                    errors.Add(key, "Required.");
                    continue;
                }

                if (InputRules.Name(errors, key + ".name", portion.Name, InputRules.MaxPortionNameLength)
                    && !seen.Add(SearchText.Normalize(portion.Name!)))
                {
                    errors.Add(key + ".name", "A portion with this name already exists for the food.");
                }

                if (portion.Grams is { } grams)
                {
                    InputRules.Grams(errors, key + ".grams", grams);
                }
                else
                {
                    errors.Add(key + ".grams", "Required.");
                }
            }
        }
    }

    /// <summary>
    /// Kcal and protein + fat + carbs limits on the per-100 g equivalent. A huge value can
    /// overflow <c>decimal</c> on the way; it is over the limit either way.
    /// </summary>
    private void CheckPer100gLimits(ValidationErrors errors, string prefix, NutritionBasis basis)
    {
        static decimal Per100g(decimal value, NutritionBasis basis, decimal? portionGrams) =>
            basis == NutritionBasis.Per100g ? value : Nutrition.Round(value * 100m / portionGrams!.Value);

        bool kcalOver;
        try
        {
            kcalOver = Per100g(Kcal!.Value, basis, StandardPortionGrams) > InputRules.MaxKcalPer100g;
        }
        catch (OverflowException)
        {
            kcalOver = true;
        }

        if (kcalOver)
        {
            errors.Add(prefix + "kcal", $"At most {InputRules.MaxKcalPer100g} kcal per 100 g.");
        }

        bool macrosOver;
        try
        {
            macrosOver = Per100g(Protein!.Value, basis, StandardPortionGrams)
                + Per100g(Fat!.Value, basis, StandardPortionGrams)
                + Per100g(Carbs!.Value, basis, StandardPortionGrams) > InputRules.MaxMacrosPer100g;
        }
        catch (OverflowException)
        {
            macrosOver = true;
        }

        if (macrosOver)
        {
            const string message = "Protein, fat and carbs together are at most 100 g per 100 g.";
            errors.Add(prefix + "protein", message);
            errors.Add(prefix + "fat", message);
            errors.Add(prefix + "carbs", message);
        }
    }
}

/// <summary>Limits from design item 16a, shared by foods, manufacturers and entries.</summary>
public static class InputRules
{
    public const int MaxFoodNameLength = 200;
    public const int MaxPortionNameLength = 50;
    public const decimal MaxGrams = 5000m;
    public const decimal MaxPortionFraction = 10m;
    public const decimal MaxKcalPer100g = 950m;
    public const decimal MaxMacrosPer100g = 100m;

    /// <summary>Required, 1 to <paramref name="maxLength"/> characters after trimming.</summary>
    public static bool Name(ValidationErrors errors, string key, string? name, int maxLength)
    {
        ArgumentNullException.ThrowIfNull(errors);

        if (string.IsNullOrWhiteSpace(name))
        {
            errors.Add(key, "Required.");
            return false;
        }

        if (name.Trim().Length > maxLength)
        {
            errors.Add(key, $"At most {maxLength} characters.");
            return false;
        }

        return true;
    }

    /// <summary>Required, at least 0, at most 1 decimal.</summary>
    public static bool NutritionValue(ValidationErrors errors, string key, decimal? value)
    {
        ArgumentNullException.ThrowIfNull(errors);

        if (value is not { } v)
        {
            errors.Add(key, "Required.");
            return false;
        }

        if (v < 0)
        {
            errors.Add(key, "Must not be negative.");
            return false;
        }

        return OneDecimal(errors, key, v);
    }

    /// <summary>More than 0, at most 5000, at most 1 decimal.</summary>
    public static bool Grams(ValidationErrors errors, string key, decimal grams)
    {
        ArgumentNullException.ThrowIfNull(errors);

        if (grams <= 0 || grams > MaxGrams)
        {
            errors.Add(key, $"Must be more than 0 and at most {MaxGrams} g.");
            return false;
        }

        return OneDecimal(errors, key, grams);
    }

    /// <summary>More than 0, at most 10.</summary>
    public static bool PortionFraction(ValidationErrors errors, string key, decimal fraction)
    {
        ArgumentNullException.ThrowIfNull(errors);

        if (fraction <= 0 || fraction > MaxPortionFraction)
        {
            errors.Add(key, $"Must be more than 0 and at most {MaxPortionFraction}.");
            return false;
        }

        return true;
    }

    /// <summary>At most 1 decimal place.</summary>
    public static bool OneDecimal(ValidationErrors errors, string key, decimal value)
    {
        if (decimal.Round(value, 1) != value)
        {
            errors.Add(key, "At most 1 decimal place.");
            return false;
        }

        return true;
    }
}

/// <summary>Maps food entities to response bodies.</summary>
public static class FoodMapping
{
    public static FoodSearchItem ToSearchItem(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);
        return new FoodSearchItem(
            food.Id,
            food.Name,
            food.ManufacturerId,
            food.Manufacturer?.Name,
            food.IsFavorite,
            food.Basis,
            food.Kcal,
            food.Protein,
            food.Fat,
            food.Carbs,
            food.StandardPortionGrams,
            ToPortions(food),
            food.Barcode);
    }

    public static FoodView ToView(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);
        return new FoodView(
            food.Id,
            food.Name,
            food.ManufacturerId,
            food.Manufacturer?.Name,
            food.IsFavorite,
            food.Basis,
            food.Kcal,
            food.Protein,
            food.Fat,
            food.Carbs,
            food.StandardPortionGrams,
            ToPortions(food),
            food.Source,
            food.IsArchived,
            food.Barcode);
    }

    private static List<PortionDto> ToPortions(Food food) =>
        food.Portions.OrderBy(p => p.Id).Select(p => new PortionDto(p.Id, p.Name, p.Grams)).ToList();
}
