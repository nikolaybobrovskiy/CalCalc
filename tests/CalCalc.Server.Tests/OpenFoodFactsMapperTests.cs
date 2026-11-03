using System.Text.Json;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.OpenFoodFacts;

namespace CalCalc.Server.Tests;

/// <summary>The Open Food Facts product to proposal mapping (design item 67).</summary>
public sealed class OpenFoodFactsMapperTests
{
    private const string Code = "3017624010701";

    private static OpenFoodFactsLookupView Map(string productJson)
    {
        using var document = JsonDocument.Parse(productJson);
        return OpenFoodFactsMapper.Map(Code, document.RootElement);
    }

    [Fact]
    public void FullProductGivesAllValues()
    {
        var view = Map("""
            {"code":"3017624010701","product_name":"Nutella","brands":"Nutella, Ferrero","quantity":"400 g",
             "product_quantity_unit":"g",
             "nutriments":{"energy-kcal_100g":539,"energy-kj_100g":2252,"proteins_100g":6.3,"fat_100g":30.9,"carbohydrates_100g":57.5}}
            """);

        Assert.Equal(Code, view.Barcode);
        Assert.Equal("Nutella", view.Proposal.Name);
        Assert.Equal("Nutella", view.Proposal.Manufacturer);
        Assert.Equal(NutritionBasis.Per100g, view.Proposal.Basis);
        Assert.Equal(539m, view.Proposal.Kcal);
        Assert.Equal(6.3m, view.Proposal.Protein);
        Assert.Equal(30.9m, view.Proposal.Fat);
        Assert.Equal(57.5m, view.Proposal.Carbs);
        Assert.Empty(view.Missing);
        Assert.False(view.KcalFromKj);
        Assert.Equal("grams", view.Unit);
    }

    [Fact]
    public void KilojoulesOnlyAreConvertedToKcal()
    {
        var view = Map("""
            {"product_name":"Nutella","product_quantity_unit":"g",
             "nutriments":{"energy-kj_100g":2228,"proteins_100g":6.3,"fat_100g":30.9,"carbohydrates_100g":57.5}}
            """);

        Assert.Equal(532.5m, view.Proposal.Kcal);
        Assert.True(view.KcalFromKj);
    }

    [Fact]
    public void EnergyInKilojoulesIsUsedWhenNothingElseIsThere()
    {
        var view = Map("""
            {"product_name":"Oat biscuits","product_quantity_unit":"g",
             "nutriments":{"energy_100g":1883,"proteins_100g":7.1,"fat_100g":19.2,"carbohydrates_100g":64.4}}
            """);

        Assert.Equal(450.0m, view.Proposal.Kcal);
        Assert.True(view.KcalFromKj);
    }

    [Fact]
    public void ValuesAsStringsAreRead()
    {
        var view = Map("""
            {"product_name":"Kefir 2.5%","brands":"Простоквашино","product_quantity_unit":"g",
             "nutriments":{"energy-kcal_100g":"53","proteins_100g":"2.9","fat_100g":"2.5","carbohydrates_100g":"4.04"}}
            """);

        Assert.Equal(53m, view.Proposal.Kcal);
        Assert.Equal(2.9m, view.Proposal.Protein);
        Assert.Equal(2.5m, view.Proposal.Fat);
        Assert.Equal(4.0m, view.Proposal.Carbs);
        Assert.Empty(view.Missing);
    }

    [Fact]
    public void MissingFatIsNullAndListed()
    {
        var view = Map("""
            {"product_name":"Buckwheat","brands":"Мистраль","product_quantity_unit":"g",
             "nutriments":{"energy-kcal_100g":313,"proteins_100g":12.6,"carbohydrates_100g":62.1}}
            """);

        Assert.Null(view.Proposal.Fat);
        Assert.Equal(["fat"], view.Missing);
    }

    [Fact]
    public void KcalAboveTheLimitIsNullAndListed()
    {
        var view = Map("""
            {"product_name":"Sunflower oil","brands":"Слобода","product_quantity_unit":"g",
             "nutriments":{"energy-kcal_100g":2000,"proteins_100g":0,"fat_100g":99.9,"carbohydrates_100g":0}}
            """);

        Assert.Null(view.Proposal.Kcal);
        Assert.Equal(["kcal"], view.Missing);
        Assert.False(view.KcalFromKj);
        Assert.Equal(0m, view.Proposal.Protein);
    }

    [Fact]
    public void RussianNameIsUsedWhenThereIsNoProductName()
    {
        var view = Map("""{"product_name":"","product_name_ru":"Творог  5%","product_quantity_unit":"g","nutriments":{}}""");

        Assert.Equal("Творог 5%", view.Proposal.Name);
    }

    [Fact]
    public void ValuesJustOutsideTheLimitsAreNotRoundedIntoRange()
    {
        var view = Map("""
            {"product_name":"Ghee","brands":"Экомилк","product_quantity_unit":"g",
             "nutriments":{"energy-kcal_100g":950.01,"proteins_100g":100.01,"fat_100g":-0.01,"carbohydrates_100g":0.04}}
            """);

        Assert.Equal(["kcal", "protein", "fat"], view.Missing);
        Assert.Equal(0.0m, view.Proposal.Carbs);
    }

    [Fact]
    public void FirstBrandIsTheManufacturer()
    {
        var view = Map("""{"product_name":"Yogurt","brands":"Danone, Простоквашино","product_quantity_unit":"g"}""");

        Assert.Equal("Danone", view.Proposal.Manufacturer);
    }

    [Fact]
    public void ProductWithoutNameAndValuesListsEverything()
    {
        var view = Map("""{"code":"4600605012345"}""");

        Assert.Equal(["name", "manufacturer", "kcal", "protein", "fat", "carbs"], view.Missing);
        Assert.Null(view.Proposal.Name);
        Assert.Equal(NutritionBasis.Per100g, view.Proposal.Basis);
    }

    [Fact]
    public void ValuesPer100MillilitresAreDropped()
    {
        var view = Map("""
            {"product_name":"Milk 3.2%","brands":"Простоквашино","quantity":"930 ml","product_quantity_unit":"ml",
             "nutriments":{"energy-kcal_100g":58,"proteins_100g":2.9,"fat_100g":3.2,"carbohydrates_100g":4.7}}
            """);

        Assert.Equal("volume", view.Unit);
        Assert.Equal("Milk 3.2%", view.Proposal.Name);
        Assert.Equal("Простоквашино", view.Proposal.Manufacturer);
        Assert.Null(view.Proposal.Kcal);
        Assert.Null(view.Proposal.Protein);
        Assert.Null(view.Proposal.Fat);
        Assert.Null(view.Proposal.Carbs);
        Assert.Equal(["kcal", "protein", "fat", "carbs"], view.Missing);
    }

    [Fact]
    public void ValuesWithoutAQuantityUnitAreDropped()
    {
        var view = Map("""
            {"product_name":"Cottage cheese","brands":"Савушкин",
             "nutriments":{"energy-kcal_100g":121,"proteins_100g":16,"fat_100g":5,"carbohydrates_100g":3}}
            """);

        Assert.Equal("unknown", view.Unit);
        Assert.Equal(["kcal", "protein", "fat", "carbs"], view.Missing);
        Assert.Equal("Cottage cheese", view.Proposal.Name);
    }

    [Fact]
    public void KilogramsKeepTheValues()
    {
        var view = Map("""
            {"product_name":"Rice","brands":"Увелка","quantity":"1 kg","product_quantity_unit":"kg",
             "nutriments":{"energy-kcal_100g":344,"proteins_100g":6.7,"fat_100g":0.7,"carbohydrates_100g":78.9}}
            """);

        Assert.Equal("grams", view.Unit);
        Assert.Equal(344m, view.Proposal.Kcal);
        Assert.Empty(view.Missing);
    }
}
