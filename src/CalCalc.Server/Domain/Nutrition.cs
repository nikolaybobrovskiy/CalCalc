using CalCalc.Server.Data.Entities;
using AK0.CalCalcCore;
using CoreValues = AK0.CalCalcCore.NutritionValues;

namespace CalCalc.Server.Domain;

/// <summary>Kcal, protein, fat and carbs, for a basis or a total.</summary>
public sealed record NutritionValues(decimal Kcal, decimal Protein, decimal Fat, decimal Carbs);

/// <summary>
/// Nutrition arithmetic. All values are <c>decimal</c>. Rounding to 1 decimal, away from
/// zero, happens at exactly three points, in this order:
/// (1) the per-100 g snapshot of a per-portion food = <c>Round(value × 100 / StandardPortionGrams)</c>;
/// (2) grams from a fraction = <c>Round(fraction × StandardPortionGrams)</c>;
/// (3) entry totals = <c>Round(snapshot × grams / 100)</c>, from the rounded snapshot and grams.
/// Day totals are sums of stored entry totals and are not rounded again.
/// </summary>
public static class Nutrition
{
    /// <summary>
    /// True for a per-portion food with no standard portion weight. Such a food is logged by
    /// fraction of a portion only; its entries have no grams.
    /// </summary>
    public static bool IsPortionOnly(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);
        return Kernel.IsPortionOnly(food.Basis == NutritionBasis.PerPortion, food.StandardPortionGrams.HasValue);
    }

    /// <summary>The values of one standard portion as printed; only for a per-portion food.</summary>
    public static NutritionValues OnePortion(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);
        if (food.Basis != NutritionBasis.PerPortion)
        {
            throw new InvalidOperationException("The food is not given per portion.");
        }

        return new NutritionValues(food.Kcal, food.Protein, food.Fat, food.Carbs);
    }

    /// <summary>
    /// Totals for a fraction of a portion whose weight is unknown: each value times the
    /// fraction, rounded once (the single rounding point of a portion-only entry).
    /// </summary>
    public static NutritionValues ForPortionFraction(NutritionValues onePortion, decimal fraction)
    {
        ArgumentNullException.ThrowIfNull(onePortion);
        return FromCore(Kernel.ForPortionFraction(ToCore(onePortion), fraction));
    }

    /// <summary>The food's values normalised to 100 g (rounding point 1). Needs a portion weight for a per-portion food.</summary>
    public static NutritionValues Per100g(Food food)
    {
        ArgumentNullException.ThrowIfNull(food);

        CoreValues result = default;
        var status = Kernel.TryPer100g(new CoreValues(food.Kcal, food.Protein, food.Fat, food.Carbs),
            food.Basis != NutritionBasis.Per100g, food.StandardPortionGrams.HasValue,
            food.StandardPortionGrams.GetValueOrDefault(), ref result);
        CheckStatus(status);
        return FromCore(result);
    }

    /// <summary>Grams for a fraction of the standard portion (rounding point 2).</summary>
    public static decimal GramsFromFraction(Food food, decimal fraction)
    {
        ArgumentNullException.ThrowIfNull(food);
        decimal result = default;
        var status = Kernel.TryGramsFromFraction(food.StandardPortionGrams.GetValueOrDefault(), fraction, ref result);
        CheckStatus(status);
        return result;
    }

    /// <summary>Totals for an amount, from a per-100 g snapshot (rounding point 3).</summary>
    public static NutritionValues ForEntry(NutritionValues per100g, decimal grams)
    {
        ArgumentNullException.ThrowIfNull(per100g);
        return FromCore(Kernel.ForEntry(ToCore(per100g), grams));
    }

    /// <summary>Rounds to 1 decimal place, midpoints away from zero.</summary>
    public static decimal Round(decimal value) => Kernel.RoundNutrition(value);

    internal static CoreValues ToCore(NutritionValues values) => new(values.Kcal, values.Protein, values.Fat, values.Carbs);

    internal static NutritionValues FromCore(CoreValues values) => new(values.Kcal, values.Protein, values.Fat, values.Carbs);

    private static void CheckStatus(Status status)
    {
        if (status == Status.PreconditionFailed)
        {
            throw new InvalidOperationException("The food has no standard portion weight.");
        }
        if (status == Status.DecimalOverflow) throw new OverflowException();
        if (status != Status.Ok) throw new InvalidOperationException($"Native AK0 kernel failed: {status}.");
    }
}
