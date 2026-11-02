using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

/// <summary>
/// Per-portion foods without a standard portion weight (design notes 4 and 5): logged by
/// fraction only, with null grams and a per-portion snapshot.
/// </summary>
public sealed class PortionOnlyEntryTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    /// <summary>"Pelmeni plate": 400 kcal per portion, no weight known.</summary>
    private static Action<Dictionary<string, object?>> PortionOnlyPlate(decimal kcal = 400m) => b =>
    {
        b["basis"] = "PerPortion";
        b["kcal"] = kcal;
        b["protein"] = 24m;
        b["fat"] = 10m;
        b["carbs"] = 52m;
    };

    private static object FractionEntry(Guid id, string date, int? foodId = null, object? newFood = null, decimal fraction = 1m) =>
        new { id, date, foodId, newFood, grams = (decimal?)null, portionFraction = fraction };

    private static object GramsEntry(Guid id, string date, int foodId, decimal grams) =>
        new { id, date, foodId, newFood = (object?)null, grams, portionFraction = (decimal?)null };

    [Fact]
    public async Task CreateAndLogByFractionWithoutWeight()
    {
        using var client = factory.CreateClient();
        var name = $"Pelmeni plate {Api.Token()}";
        var id = Guid.NewGuid();

        using var response = await client.PostAsJsonAsync("/api/entries",
            FractionEntry(id, "2026-11-02", newFood: Api.FoodBody(name, PortionOnlyPlate()), fraction: 0.5m));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var entry = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("grams").ValueKind);
        Assert.Equal(0.5m, entry.Dec("portionFraction"));
        Assert.Equal(200m, entry.Dec("kcal"));
        Assert.Equal(12m, entry.Dec("protein"));
        Assert.Equal(5m, entry.Dec("fat"));
        Assert.Equal(26m, entry.Dec("carbs"));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var stored = await db.Entries.AsNoTracking().SingleAsync(e => e.Id == id);
        Assert.Null(stored.Grams);
        Assert.Null(stored.KcalPer100g);
        Assert.Null(stored.ProteinPer100g);
        Assert.Null(stored.FatPer100g);
        Assert.Null(stored.CarbsPer100g);
        Assert.Equal(400m, stored.KcalPerPortion);
        Assert.Equal(24m, stored.ProteinPerPortion);
        Assert.Equal(10m, stored.FatPerPortion);
        Assert.Equal(52m, stored.CarbsPerPortion);
    }

    [Fact]
    public async Task SearchAndDayShowPortionOnlyFood()
    {
        using var client = factory.CreateClient();
        var name = $"Vareniki {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, PortionOnlyPlate(300m));
        var id = Guid.NewGuid();
        using var logged = await client.PostAsJsonAsync("/api/entries", FractionEntry(id, "2026-11-04", food.Id()));
        Assert.Equal(HttpStatusCode.Created, logged.StatusCode);

        var found = await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(name)}");
        var item = Assert.Single(found.EnumerateArray());
        Assert.Equal(JsonValueKind.Null, item.GetProperty("standardPortionGrams").ValueKind);
        Assert.Equal("PerPortion", item.GetProperty("basis").GetString());
        Assert.Equal(300m, item.Dec("kcal"));

        var day = await Api.GetJsonAsync(client, "/api/days/2026-11-04");
        var entry = day.GetProperty("entries").EnumerateArray()
            .Single(e => e.GetProperty("id").GetGuid() == id);
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("grams").ValueKind);
        Assert.Equal(1m, entry.Dec("portionFraction"));
        Assert.Equal(300m, entry.Dec("kcal"));
        Assert.Equal(300m, day.GetProperty("totals").Dec("kcal"));
    }

    [Fact]
    public async Task EditFractionAndDateRecomputesFromSnapshot()
    {
        using var client = factory.CreateClient();
        var name = $"Blini plate {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, PortionOnlyPlate());
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", FractionEntry(id, "2026-11-05", food.Id()));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var url = $"/api/entries/{id}";

        using var fraction = await client.PutAsJsonAsync(url, new { date = "2026-11-06", grams = (decimal?)null, portionFraction = 1.5m });
        Assert.Equal(HttpStatusCode.OK, fraction.StatusCode);
        var edited = await fraction.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("2026-11-06", edited.GetProperty("date").GetString());
        Assert.Equal(JsonValueKind.Null, edited.GetProperty("grams").ValueKind);
        Assert.Equal(1.5m, edited.Dec("portionFraction"));
        Assert.Equal(600m, edited.Dec("kcal"));

        // The food's portion value changes; a date-only edit keeps the entry's own snapshot.
        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, PortionOnlyPlate(500m)));
        foodUpdate.EnsureSuccessStatusCode();
        using var dateOnly = await client.PutAsJsonAsync(url, new { date = "2026-11-07", grams = (decimal?)null, portionFraction = (decimal?)null });

        Assert.Equal(HttpStatusCode.OK, dateOnly.StatusCode);
        var moved = await dateOnly.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("2026-11-07", moved.GetProperty("date").GetString());
        Assert.Equal(1.5m, moved.Dec("portionFraction"));
        Assert.Equal(600m, moved.Dec("kcal"));
        Assert.Equal(JsonValueKind.Null, moved.GetProperty("grams").ValueKind);
    }

    [Fact]
    public async Task GramsAreRejectedForPortionOnlyEntries()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Syrniki plate {Api.Token()}", PortionOnlyPlate());
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", FractionEntry(id, "2026-11-08", food.Id()));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        using var newEntry = await client.PostAsJsonAsync("/api/entries", GramsEntry(Guid.NewGuid(), "2026-11-08", food.Id(), 100m));
        using var edit = await client.PutAsJsonAsync($"/api/entries/{id}", new { date = "2026-11-08", grams = 100m, portionFraction = (decimal?)null });

        Assert.Equal(["grams"], await Api.ErrorKeysAsync(newEntry));
        Assert.Equal(["grams"], await Api.ErrorKeysAsync(edit));
    }

    [Fact]
    public async Task EntryViewCarriesThePerPortionSnapshotForPortionOnlyEntries()
    {
        using var client = factory.CreateClient();
        var name = $"Kasha plate {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, PortionOnlyPlate(400m));
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", FractionEntry(id, "2026-11-09", food.Id(), fraction: 0.5m));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        // The entry's own one-portion values, as stored, not the food's current ones.
        var entry = await created.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(400m, entry.Dec("kcalPerPortion"));
        Assert.Equal(24m, entry.Dec("proteinPerPortion"));
        Assert.Equal(10m, entry.Dec("fatPerPortion"));
        Assert.Equal(52m, entry.Dec("carbsPerPortion"));

        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, PortionOnlyPlate(500m)));
        foodUpdate.EnsureSuccessStatusCode();
        var day = await Api.GetJsonAsync(client, "/api/days/2026-11-09");
        var listed = day.GetProperty("entries").EnumerateArray().Single(e => e.GetProperty("id").GetGuid() == id);
        Assert.Equal(400m, listed.Dec("kcalPerPortion"));
        Assert.Equal(52m, listed.Dec("carbsPerPortion"));
    }

    [Fact]
    public async Task EntryViewPerPortionFieldsAreNullForGramsEntries()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Rice cup {Api.Token()}", b =>
        {
            b["standardPortionGrams"] = 200m;
            b["basis"] = "PerPortion";
            b["kcal"] = 400m;
            b["protein"] = 8m;
            b["fat"] = 2m;
            b["carbs"] = 80m;
        });
        var id = Guid.NewGuid();
        using var created = await client.PostAsJsonAsync("/api/entries", GramsEntry(id, "2026-11-10", food.Id(), 100m));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);

        var entry = await created.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("kcalPerPortion").ValueKind);
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("carbsPerPortion").ValueKind);
        Assert.Equal(200m, entry.Dec("kcal"));
    }
}
