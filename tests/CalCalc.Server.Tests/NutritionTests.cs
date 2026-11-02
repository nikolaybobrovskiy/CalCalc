using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;

namespace CalCalc.Server.Tests;

public sealed class NutritionTests
{
    private static Food PerPortion(decimal kcal, decimal? portionGrams) => new()
    {
        Name = "Delivery dish",
        Basis = NutritionBasis.PerPortion,
        Kcal = kcal,
        Protein = 30m,
        Fat = 12m,
        Carbs = 40m,
        StandardPortionGrams = portionGrams,
    };

    [Fact]
    public void PerPortionFoodIsNormalisedTo100Grams()
    {
        var per100g = Nutrition.Per100g(PerPortion(400m, 200m));

        Assert.Equal(new NutritionValues(200m, 15m, 6m, 20m), per100g);
    }

    [Fact]
    public void Per100gFoodKeepsItsValues()
    {
        var buckwheat = new Food { Name = "Buckwheat", Basis = NutritionBasis.Per100g, Kcal = 110m, Protein = 4.2m, Fat = 1.1m, Carbs = 21.3m };

        Assert.Equal(new NutritionValues(110m, 4.2m, 1.1m, 21.3m), Nutrition.Per100g(buckwheat));
    }

    [Fact]
    public void HalfPortionGives100GramsAnd200Kcal()
    {
        var food = PerPortion(400m, 200m);

        var grams = Nutrition.GramsFromFraction(food, 0.5m);
        var totals = Nutrition.ForEntry(Nutrition.Per100g(food), grams);

        Assert.Equal(100m, grams);
        Assert.Equal(200m, totals.Kcal);
    }

    [Fact]
    public void Buckwheat180GramsGives198Kcal()
    {
        var totals = Nutrition.ForEntry(new NutritionValues(110m, 4.2m, 1.1m, 21.3m), 180m);

        Assert.Equal(198.0m, totals.Kcal);
        Assert.Equal(7.6m, totals.Protein);   // 7.56
        Assert.Equal(2.0m, totals.Fat);       // 1.98
        Assert.Equal(38.3m, totals.Carbs);    // 38.34
    }

    [Fact]
    public void OneThirdCaseUsesTheRoundedSnapshot()
    {
        // 100 kcal per 300 g portion: snapshot 33.3 kcal/100 g; 1 portion = 300 g → 99.9 kcal, not 100.
        var food = PerPortion(100m, 300m);

        var per100g = Nutrition.Per100g(food);
        var grams = Nutrition.GramsFromFraction(food, 1m);
        var totals = Nutrition.ForEntry(per100g, grams);

        Assert.Equal(33.3m, per100g.Kcal);
        Assert.Equal(300m, grams);
        Assert.Equal(99.9m, totals.Kcal);
    }

    [Fact]
    public void FractionGramsAreRounded()
    {
        // 1.5 × 85.5 g = 128.25 g → 128.3 g (midpoint away from zero).
        Assert.Equal(128.3m, Nutrition.GramsFromFraction(PerPortion(300m, 85.5m), 1.5m));
    }

    [Fact]
    public void RoundGoesAwayFromZeroAtMidpoint()
    {
        Assert.Equal(12.4m, Nutrition.Round(12.35m));
        Assert.Equal(12.3m, Nutrition.Round(12.34m));
    }

    [Fact]
    public void PortionOnlyFoodTotalsAreValueTimesFractionRoundedOnce()
    {
        var food = PerPortion(400m, null);

        Assert.True(Nutrition.IsPortionOnly(food));
        var totals = Nutrition.ForPortionFraction(Nutrition.OnePortion(food), 0.5m);

        Assert.Equal(new NutritionValues(200m, 15m, 6m, 20m), totals);
    }

    [Fact]
    public void PortionWithWeightIsNotPortionOnly()
    {
        Assert.False(Nutrition.IsPortionOnly(PerPortion(400m, 200m)));
        Assert.False(Nutrition.IsPortionOnly(new Food { Basis = NutritionBasis.Per100g }));
    }

    [Fact]
    public void PerPortionFoodWithoutPortionWeightThrows()
    {
        var food = PerPortion(400m, null);

        Assert.Throws<InvalidOperationException>(() => Nutrition.Per100g(food));
        Assert.Throws<InvalidOperationException>(() => Nutrition.GramsFromFraction(food, 0.5m));
    }
}
