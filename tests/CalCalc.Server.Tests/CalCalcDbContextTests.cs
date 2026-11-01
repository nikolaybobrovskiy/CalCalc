using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

public sealed class CalCalcDbContextTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    [Fact]
    public async Task SaveSetsSearchNamesAndTimestamps()
    {
        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var food = new Food
        {
            Name = "Творог  Простоквашино Ё",
            Manufacturer = new Manufacturer { Name = " Простоквашино " },
            Basis = NutritionBasis.Per100g,
            Kcal = 121m,
            Protein = 18m,
            Fat = 5m,
            Carbs = 3.3m,
            Source = FoodSource.Manual,
        };
        db.Foods.Add(food);

        await db.SaveChangesAsync();

        Assert.Equal("творог простоквашино е", food.SearchName);
        Assert.Equal("простоквашино", food.Manufacturer.SearchName);
        Assert.NotEqual(default, food.CreatedAt);
        Assert.Equal(food.CreatedAt, food.UpdatedAt);

        food.Name = "Творог 5%";
        await db.SaveChangesAsync();
        Assert.Equal("творог 5%", food.SearchName);
        Assert.True(food.UpdatedAt >= food.CreatedAt);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("0")]
    public async Task PerPortionFoodNeedsPositivePortionWeight(string? portionGrams)
    {
        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        db.Foods.Add(new Food
        {
            Name = "Grow Food bowl " + Guid.NewGuid().ToString("N"),
            Basis = NutritionBasis.PerPortion,
            Kcal = 450m,
            Protein = 30m,
            Fat = 15m,
            Carbs = 45m,
            StandardPortionGrams = portionGrams is null ? null : decimal.Parse(portionGrams, System.Globalization.CultureInfo.InvariantCulture),
        });

        await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
    }

    [Fact]
    public async Task ManufacturerSearchNameIsUnique()
    {
        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        db.Manufacturers.Add(new Manufacturer { Name = "Danone" });
        await db.SaveChangesAsync();
        db.Manufacturers.Add(new Manufacturer { Name = "DANONE " });

        await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
    }
}
