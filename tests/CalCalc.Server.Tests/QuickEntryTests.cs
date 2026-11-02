using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

/// <summary>Quick entries: kcal and optional macros logged without a food.</summary>
public sealed class QuickEntryTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static object QuickCreate(Guid id, string date, object? quick) =>
        new { id, date, foodId = (int?)null, newFood = (object?)null, grams = (decimal?)null, portionFraction = (decimal?)null, quick };

    private static object Quick(decimal? kcal, decimal? protein = null, decimal? fat = null, decimal? carbs = null, string? note = null) =>
        new { kcal, protein, fat, carbs, note };

    [Fact]
    public async Task CreateStoresValuesWithoutFoodAndEmptyMacrosAreZero()
    {
        using var client = factory.CreateClient();
        var id = Guid.NewGuid();

        using var response = await client.PostAsJsonAsync("/api/entries",
            QuickCreate(id, "2026-12-01", Quick(650m, protein: 27.6m, fat: null, carbs: 52.9m, note: "  Lunch at work ")));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var entry = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("Quick", entry.GetProperty("kind").GetString());
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("foodId").ValueKind);
        Assert.Equal("Lunch at work", entry.GetProperty("foodName").GetString());
        Assert.Equal("Lunch at work", entry.GetProperty("note").GetString());
        Assert.Equal(650m, entry.Dec("kcal"));
        Assert.Equal(27.6m, entry.Dec("protein"));
        Assert.Equal(0m, entry.Dec("fat"));
        Assert.Equal(52.9m, entry.Dec("carbs"));
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("grams").ValueKind);
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("portionFraction").ValueKind);
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("kcalPer100g").ValueKind);
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("kcalPerPortion").ValueKind);

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var stored = await db.Entries.AsNoTracking().SingleAsync(e => e.Id == id);
        Assert.Equal(EntryKind.Quick, stored.Kind);
        Assert.Null(stored.FoodId);
        Assert.Equal("", stored.FoodName);
    }

    [Fact]
    public async Task NameFallsBackToQuickEntryWithoutNote()
    {
        using var client = factory.CreateClient();

        using var response = await client.PostAsJsonAsync("/api/entries",
            QuickCreate(Guid.NewGuid(), "2026-12-01", Quick(300m, note: "   ")));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var entry = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("Quick entry", entry.GetProperty("foodName").GetString());
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("note").ValueKind);
    }

    [Fact]
    public async Task CreateTwiceWithTheSameIdReturnsTheExistingEntry()
    {
        using var client = factory.CreateClient();
        var id = Guid.NewGuid();
        var body = QuickCreate(id, "2026-12-02", Quick(400m, 20m, 10m, 50m));

        using var first = await client.PostAsJsonAsync("/api/entries", body);
        using var second = await client.PostAsJsonAsync("/api/entries", body);

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        var day = await Api.GetJsonAsync(client, "/api/days/2026-12-02");
        Assert.Single(day.GetProperty("entries").EnumerateArray());
    }

    [Fact]
    public async Task EditChangesValuesNoteAndDate()
    {
        using var client = factory.CreateClient();
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries",
            QuickCreate(id, "2026-12-03", Quick(500m, 20m, 15m, 60m, "Dinner")));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        using var updated = await client.PutAsJsonAsync($"/api/entries/{id}", new
        {
            date = "2026-12-04",
            grams = (decimal?)null,
            portionFraction = (decimal?)null,
            quick = Quick(450m, 22.5m, null, 40m, null),
        });

        Assert.Equal(HttpStatusCode.OK, updated.StatusCode);
        var entry = await updated.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("2026-12-04", entry.GetProperty("date").GetString());
        Assert.Equal(450m, entry.Dec("kcal"));
        Assert.Equal(22.5m, entry.Dec("protein"));
        Assert.Equal(0m, entry.Dec("fat"));
        Assert.Equal(40m, entry.Dec("carbs"));
        Assert.Equal("Quick entry", entry.GetProperty("foodName").GetString());
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("note").ValueKind);
    }

    [Fact]
    public async Task DateOnlyEditKeepsQuickValues()
    {
        using var client = factory.CreateClient();
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", QuickCreate(id, "2026-12-05", Quick(500m, 20m, 15m, 60m, "Dinner")));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        using var updated = await client.PutAsJsonAsync($"/api/entries/{id}", new { date = "2026-12-06", grams = (decimal?)null, portionFraction = (decimal?)null });

        Assert.Equal(HttpStatusCode.OK, updated.StatusCode);
        var entry = await updated.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("2026-12-06", entry.GetProperty("date").GetString());
        Assert.Equal(500m, entry.Dec("kcal"));
        Assert.Equal("Dinner", entry.GetProperty("note").GetString());
    }

    [Fact]
    public async Task EditRejectsGramsAndFoodEntriesRejectQuickValues()
    {
        using var client = factory.CreateClient();
        var quickId = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", QuickCreate(quickId, "2026-12-07", Quick(500m)));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var food = await Api.CreateFoodAsync(client, $"Rice {Api.Token()}");
        var foodEntry = await Api.LogGramsAsync(client, food.Id(), 100m, "2026-12-07");

        using var gramsOnQuick = await client.PutAsJsonAsync($"/api/entries/{quickId}", new { date = "2026-12-07", grams = 100m, portionFraction = (decimal?)null });
        using var quickOnFood = await client.PutAsJsonAsync($"/api/entries/{foodEntry.GetProperty("id").GetGuid()}",
            new { date = "2026-12-07", grams = (decimal?)null, portionFraction = (decimal?)null, quick = Quick(300m) });

        Assert.Contains("grams", await Api.ErrorKeysAsync(gramsOnQuick));
        Assert.Contains("quick", await Api.ErrorKeysAsync(quickOnFood));
    }

    [Fact]
    public async Task DeleteRemovesTheEntry()
    {
        using var client = factory.CreateClient();
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", QuickCreate(id, "2026-12-08", Quick(500m)));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        using var deleted = await client.DeleteAsync($"/api/entries/{id}");

        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        var day = await Api.GetJsonAsync(client, "/api/days/2026-12-08");
        Assert.Empty(day.GetProperty("entries").EnumerateArray());
    }

    [Fact]
    public async Task KcalIsRequiredAndMustBeAboveZero()
    {
        using var client = factory.CreateClient();

        using var missing = await client.PostAsJsonAsync("/api/entries", QuickCreate(Guid.NewGuid(), "2026-12-09", Quick(null, 10m)));
        using var zero = await client.PostAsJsonAsync("/api/entries", QuickCreate(Guid.NewGuid(), "2026-12-09", Quick(0m)));
        using var negative = await client.PostAsJsonAsync("/api/entries", QuickCreate(Guid.NewGuid(), "2026-12-09", Quick(-50m)));

        Assert.Contains("quick.kcal", await Api.ErrorKeysAsync(missing));
        Assert.Contains("quick.kcal", await Api.ErrorKeysAsync(zero));
        Assert.Contains("quick.kcal", await Api.ErrorKeysAsync(negative));
        var day = await Api.GetJsonAsync(client, "/api/days/2026-12-09");
        Assert.Empty(day.GetProperty("entries").EnumerateArray());
    }

    [Fact]
    public async Task OtherValuesAreChecked()
    {
        using var client = factory.CreateClient();
        var longNote = new string('x', 201);

        using var response = await client.PostAsJsonAsync("/api/entries",
            QuickCreate(Guid.NewGuid(), "2026-12-09", Quick(250.55m, -1m, 5.55m, 20000m, longNote)));

        var keys = await Api.ErrorKeysAsync(response);
        Assert.Contains("quick.kcal", keys);
        Assert.Contains("quick.protein", keys);
        Assert.Contains("quick.fat", keys);
        Assert.Contains("quick.carbs", keys);
        Assert.Contains("quick.note", keys);
    }

    [Fact]
    public async Task QuickEntryNeedsNoAmountAndExcludesFoodAndAmount()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Oats {Api.Token()}");

        using var withFood = await client.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2026-12-10",
            foodId = food.Id(),
            newFood = (object?)null,
            grams = (decimal?)null,
            portionFraction = (decimal?)null,
            quick = Quick(300m),
        });
        using var withGrams = await client.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2026-12-10",
            foodId = (int?)null,
            newFood = (object?)null,
            grams = 100m,
            portionFraction = (decimal?)null,
            quick = Quick(300m),
        });

        Assert.Contains("foodId", await Api.ErrorKeysAsync(withFood));
        Assert.Contains("grams", await Api.ErrorKeysAsync(withGrams));
    }

    [Fact]
    public async Task TotalsCountQuickEntriesLikeAnyEntry()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Yogurt {Api.Token()}", b => { b["kcal"] = 60m; b["protein"] = 4m; b["fat"] = 2m; b["carbs"] = 6m; });
        await Api.LogGramsAsync(client, food.Id(), 200m, "2026-12-11");
        using var created = await client.PostAsJsonAsync("/api/entries", QuickCreate(Guid.NewGuid(), "2026-12-11", Quick(500m, 25m, null, 55.5m)));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        var day = await Api.GetJsonAsync(client, "/api/days/2026-12-11");

        var totals = day.GetProperty("totals");
        Assert.Equal(620m, totals.Dec("kcal"));
        Assert.Equal(33m, totals.Dec("protein"));
        Assert.Equal(4m, totals.Dec("fat"));
        Assert.Equal(67.5m, totals.Dec("carbs"));
        Assert.Equal(2, day.GetProperty("entries").GetArrayLength());
    }

    [Fact]
    public async Task QuickEntriesDoNotTouchFoodSearchOrUsage()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var food = await Api.CreateFoodAsync(client, $"Porridge {token}");

        using var created = await client.PostAsJsonAsync("/api/entries", QuickCreate(Guid.NewGuid(), "2026-12-12", Quick(300m, note: $"Porridge {token} at work")));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        var found = await Api.GetJsonAsync(client, $"/api/foods?q={token}");
        Assert.Equal(food.Id(), Assert.Single(found.EnumerateArray()).Id());
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal(0, await db.Foods.Where(f => f.Id == food.Id()).Select(f => f.UseCount).SingleAsync());
    }
}
