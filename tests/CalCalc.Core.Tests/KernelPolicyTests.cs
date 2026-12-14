using System.Runtime.CompilerServices;
using System.Text.Json;
using AK0.CalCalcCore;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Features.OpenFoodFacts;
using CalCalc.Server.Features.Recognition;

namespace CalCalc.Core.Tests;

public sealed class KernelPolicyTests
{
    [Fact]
    public void UpdatePolicyUsesStoredSnapshotAfterBasisChange()
    {
        var food = new Food { Basis = NutritionBasis.PerPortion };
        var portionEntry = new Entry { Food = food, PortionFraction = 1m };
        food.Basis = NutritionBasis.Per100g;
        food.StandardPortionGrams = 100m;
        var portionSnapshot = EntryEndpoints.CheckUpdatePolicy(portionEntry, new EntryUpdate(null, 50m, null));
        Assert.Equal(4L, portionSnapshot.Code);

        var gramsEntry = new Entry { Food = food, Grams = 50m };
        food.Basis = NutritionBasis.PerPortion;
        food.StandardPortionGrams = null;
        var update = new EntryUpdate(null, null, 0.255m);
        Assert.Equal(5L, EntryEndpoints.CheckUpdatePolicy(gramsEntry, update).Code);
        food.StandardPortionGrams = 100m;
        var gramsSnapshot = EntryEndpoints.CheckUpdatePolicy(gramsEntry, update);
        Assert.Equal(0L, gramsSnapshot.Code);
        Assert.Equal(25.5m, gramsSnapshot.ComputedGrams);
    }

    [Fact]
    public void UpdatePolicyCoversQuickAndHistoricalAmountDecisions()
    {
        Assert.Equal(1L, Kernel.CheckEntryUpdatePolicy(true, false, false, 0m, true, false, 0m, true, false).Code);
        Assert.Equal(2L, Kernel.CheckEntryUpdatePolicy(true, false, false, 0m, false, false, 0m, true, false).Code);
        Assert.Equal(0L, Kernel.CheckEntryUpdatePolicy(true, false, false, 0m, false, false, 0m, true, true).Code);
        Assert.Equal(3L, Kernel.CheckEntryUpdatePolicy(false, true, true, 100m, false, false, 0m, true, true).Code);
        Assert.Equal(5L, Kernel.CheckEntryUpdatePolicy(false, true, false, 0m, false, true, 1m, false, false).Code);
        var tooMuch = Kernel.CheckEntryUpdatePolicy(false, true, true, 1000m, false, true, 6m, false, false);
        Assert.Equal(6L, tooMuch.Code);
        Assert.Equal(6000m, tooMuch.ComputedGrams);
        var tooLittle = Kernel.CheckEntryUpdatePolicy(false, true, true, 0.01m, false, true, 1m, false, false);
        Assert.Equal(6L, tooLittle.Code);
        Assert.Equal(0m, tooLittle.ComputedGrams);
        Assert.Equal(0L, Kernel.CheckEntryUpdatePolicy(false, false, false, 0m, false, true, 2m, false, false).Code);
    }

    [Fact]
    public void EntryUnitsAreMappedExplicitlyAndMidpointsRoundAwayFromZero()
    {
        var food = new Food { Basis = NutritionBasis.Per100g, StandardPortionGrams = 10m };
        Assert.Equal<(decimal?, decimal?)>((null, null), EntryTextAmounts.For(food, 1m, null));
        Assert.Equal<(decimal?, decimal?)>((1.1m, null), EntryTextAmounts.For(food, 1.05m, EntryTextUnit.Grams));
        Assert.Equal<(decimal?, decimal?)>((1.1m, null), EntryTextAmounts.For(food, 1.05m, EntryTextUnit.Millilitres));
        Assert.Equal<(decimal?, decimal?)>((10m, 1m), EntryTextAmounts.For(food, 1m, EntryTextUnit.Portion));
        Assert.Equal<(decimal?, decimal?)>((null, null), EntryTextAmounts.For(food, null, EntryTextUnit.Grams));
        Assert.Throws<ArgumentOutOfRangeException>(() => EntryTextAmounts.For(food, 1m, (EntryTextUnit)99));
        food.Basis = NutritionBasis.PerPortion;
        Assert.Equal<(decimal?, decimal?)>((null, 0.11m), EntryTextAmounts.For(food, 1.05m, EntryTextUnit.Grams));
        Assert.Equal(-1.1m, Kernel.RoundNutrition(-1.05m));
    }

    [Fact]
    public void OffMappingPreservesParsingFallbackAndRoundingBoundaries()
    {
        using var doc = JsonDocument.Parse("""
            {"product_quantity_unit":"g","nutriments":{"energy-kj_100g":"4.184","proteins_100g":"1.05","fat_100g":-0.01,"carbohydrates_100g":100.01}}
            """);
        var mapped = OpenFoodFactsMapper.Map("12345678", doc.RootElement);
        Assert.True(mapped.KcalFromKj);
        Assert.Equal(1m, mapped.Proposal.Kcal);
        Assert.Equal(1.1m, mapped.Proposal.Protein);
        Assert.Null(mapped.Proposal.Fat);
        Assert.Null(mapped.Proposal.Carbs);
        using var invalidKcal = JsonDocument.Parse("""
            {"product_quantity_unit":"g","nutriments":{"energy-kcal_100g":"bad","energy-kj_100g":418.4}}
            """);
        var noFallback = OpenFoodFactsMapper.Map("12345678", invalidKcal.RootElement);
        Assert.Null(noFallback.Proposal.Kcal);
        Assert.False(noFallback.KcalFromKj);
    }

    [Fact]
    public void AdaptersContainNoDuplicateAmountOrOffArithmetic()
    {
        var root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(ThisFile())!, "..", ".."));
        var recognition = File.ReadAllText(Path.Combine(root, "src", "CalCalc.Server", "Features", "Recognition", "EntryTextEndpoint.cs"));
        var amount = recognition[recognition.IndexOf("public static (decimal? Grams, decimal? Fraction) For", StringComparison.Ordinal)..
            recognition.IndexOf("public static NutritionValues? Totals", StringComparison.Ordinal)];
        Assert.Contains("Kernel.ResolveEntryTextAmount", amount);
        Assert.Contains("null => 0L", amount);
        Assert.Contains("EntryTextUnit.Grams => 1L", amount);
        Assert.Contains("EntryTextUnit.Millilitres => 2L", amount);
        Assert.Contains("EntryTextUnit.Portion => 3L", amount);
        Assert.DoesNotContain("Math.Round", amount);
        Assert.DoesNotContain("Nutrition.Round", amount);
        Assert.DoesNotContain("GramsFit", recognition);
        Assert.DoesNotContain("FractionFits", recognition);
        var off = File.ReadAllText(Path.Combine(root, "src", "CalCalc.Server", "Features", "OpenFoodFacts", "OpenFoodFactsMapper.cs"));
        Assert.Contains("Kernel.MapOffNutrient", off);
        Assert.DoesNotContain("4.184", off);
        Assert.DoesNotContain("Math.Round", off);
        Assert.DoesNotContain("Nutrition.Round", off);
        Assert.DoesNotContain("raw /", off);
    }

    private static string ThisFile([CallerFilePath] string path = "") => path;
}
