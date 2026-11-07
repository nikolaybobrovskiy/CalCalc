using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

public sealed class EntryEndpointsTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static object EntryBody(
        Guid id, string date, int? foodId = null, object? newFood = null, decimal? grams = null, decimal? portionFraction = null) =>
        new { id, date, foodId, newFood, grams, portionFraction };

    /// <summary>"Chicken teriyaki bowl": 400 kcal per standard portion of 200 g (CUJ 2).</summary>
    private static Action<Dictionary<string, object?>> TeriyakiBowl => b =>
    {
        b["basis"] = "PerPortion";
        b["kcal"] = 400m;
        b["protein"] = 24m;
        b["fat"] = 10m;
        b["carbs"] = 52m;
        b["standardPortionGrams"] = 200m;
    };

    private static async Task<JsonElement> DayAsync(HttpClient client, string date) =>
        await Api.GetJsonAsync(client, $"/api/days/{date}");

    private static JsonElement? FindEntry(JsonElement day, Guid id) =>
        day.GetProperty("entries").EnumerateArray()
            .Cast<JsonElement?>()
            .FirstOrDefault(e => e!.Value.GetProperty("id").GetGuid() == id);

    [Fact]
    public async Task CreateByGramsComputesTotals()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Buckwheat, boiled {Api.Token()}", b =>
        {
            b["kcal"] = 110m;
            b["protein"] = 4.2m;
            b["fat"] = 1.1m;
            b["carbs"] = 21.3m;
        });
        var id = Guid.NewGuid();

        using var response = await client.PostAsJsonAsync("/api/entries", EntryBody(id, "2026-10-01", food.Id(), grams: 180m));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var entry = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(id, entry.GetProperty("id").GetGuid());
        Assert.Equal("2026-10-01", entry.GetProperty("date").GetString());
        Assert.Equal(180m, entry.Dec("grams"));
        Assert.Equal(JsonValueKind.Null, entry.GetProperty("portionFraction").ValueKind);
        Assert.Equal(198.0m, entry.Dec("kcal"));
        Assert.Equal(7.6m, entry.Dec("protein"));
        Assert.Equal(2.0m, entry.Dec("fat"));
        Assert.Equal(38.3m, entry.Dec("carbs"));

        var stored = await Api.GetJsonAsync(client, $"/api/foods/{food.Id()}");
        Assert.Equal(food.GetProperty("name").GetString(), stored.GetProperty("name").GetString());
    }

    [Fact]
    public async Task CreateByFractionUsesStandardPortion()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Chicken teriyaki bowl {Api.Token()}", TeriyakiBowl);

        using var response = await client.PostAsJsonAsync("/api/entries", EntryBody(Guid.NewGuid(), "2026-10-02", food.Id(), portionFraction: 0.5m));

        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        var entry = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(100m, entry.Dec("grams"));
        Assert.Equal(0.5m, entry.Dec("portionFraction"));
        Assert.Equal(200m, entry.Dec("kcal"));
        Assert.Equal(12m, entry.Dec("protein"));
        Assert.Equal(5m, entry.Dec("fat"));
        Assert.Equal(26m, entry.Dec("carbs"));
    }

    [Fact]
    public async Task RepeatingTheSameIdReturnsOneEntry()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Kefir {Api.Token()}");
        var id = Guid.NewGuid();
        var body = EntryBody(id, "2026-10-03", food.Id(), grams: 250m);

        using var first = await client.PostAsJsonAsync("/api/entries", body);
        using var second = await client.PostAsJsonAsync("/api/entries", body);

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        Assert.Equal(await first.Content.ReadAsStringAsync(), await second.Content.ReadAsStringAsync());
        var day = await DayAsync(client, "2026-10-03");
        Assert.Single(day.GetProperty("entries").EnumerateArray(), e => e.GetProperty("id").GetGuid() == id);
        var stored = await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(food.GetProperty("name").GetString()!)}");
        Assert.Single(stored.EnumerateArray());
    }

    [Fact]
    public async Task NewFoodAndEntryAreCreatedTogether()
    {
        using var client = factory.CreateClient();
        var name = $"Syrniki {Api.Token()}";
        var id = Guid.NewGuid();
        var body = EntryBody(id, "2026-10-04", newFood: Api.FoodBody(name, b => b["kcal"] = 220m), grams: 150m);

        using var first = await client.PostAsJsonAsync("/api/entries", body);
        using var retry = await client.PostAsJsonAsync("/api/entries", body);

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        var entry = await first.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(name, entry.GetProperty("foodName").GetString());
        Assert.Equal(330m, entry.Dec("kcal"));
        var foods = await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(name)}");
        var food = Assert.Single(foods.EnumerateArray());
        Assert.Equal(entry.GetProperty("foodId").GetInt32(), food.Id());
    }

    [Fact]
    public async Task InvalidEntryWithNewFoodLeavesNoFood()
    {
        using var client = factory.CreateClient();
        var name = $"Pancakes {Api.Token()}";

        using var response = await client.PostAsJsonAsync("/api/entries",
            EntryBody(Guid.NewGuid(), "2026-10-05", newFood: Api.FoodBody(name), grams: 5500m));

        Assert.Contains("grams", await Api.ErrorKeysAsync(response));
        var foods = await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(name)}");
        Assert.Empty(foods.EnumerateArray());
    }

    [Fact]
    public async Task EditingAFoodDoesNotChangeExistingEntries()
    {
        using var client = factory.CreateClient();
        var name = $"Yogurt {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, b => b["kcal"] = 60m);
        var entry = await Api.LogGramsAsync(client, food.Id(), 100m, "2026-10-06");

        using var update = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name + " natural", b => b["kcal"] = 70m));
        Assert.Equal(HttpStatusCode.OK, update.StatusCode);

        var day = await DayAsync(client, "2026-10-06");
        var stored = FindEntry(day, entry.GetProperty("id").GetGuid())!.Value;
        Assert.Equal(60m, stored.Dec("kcal"));
        Assert.Equal(name, stored.GetProperty("foodName").GetString());
        var next = await Api.LogGramsAsync(client, food.Id(), 100m, "2026-10-06");
        Assert.Equal(70m, next.Dec("kcal"));
    }

    [Fact]
    public async Task EditingAnEntryRecomputesFromItsSnapshot()
    {
        using var client = factory.CreateClient();
        var name = $"Cheese {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, b => b["kcal"] = 350m);
        var entry = await Api.LogGramsAsync(client, food.Id(), 300m, "2026-10-07");
        Assert.Equal(1050m, entry.Dec("kcal"));
        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, b => b["kcal"] = 400m));
        foodUpdate.EnsureSuccessStatusCode();

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-07", grams = 30m, portionFraction = (decimal?)null });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(30m, updated.Dec("grams"));
        Assert.Equal(105m, updated.Dec("kcal"));
    }

    [Fact]
    public async Task FractionEditUsesCurrentPortionWeightAndSnapshot()
    {
        using var client = factory.CreateClient();
        var name = $"Lasagne {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, TeriyakiBowl);
        var entry = await Api.LogGramsAsync(client, food.Id(), 100m, "2026-10-08");
        // The portion weight grows to 300 g; the snapshot stays at 200 kcal per 100 g.
        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, b =>
        {
            TeriyakiBowl(b);
            b["standardPortionGrams"] = 300m;
        }));
        foodUpdate.EnsureSuccessStatusCode();

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-08", grams = (decimal?)null, portionFraction = 0.5m });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(150m, updated.Dec("grams"));
        Assert.Equal(0.5m, updated.Dec("portionFraction"));
        Assert.Equal(300m, updated.Dec("kcal"));
    }

    [Fact]
    public async Task GramsEditClearsPortionFraction()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Poke bowl {Api.Token()}", TeriyakiBowl);
        using var created = await client.PostAsJsonAsync("/api/entries", EntryBody(Guid.NewGuid(), "2026-10-09", food.Id(), portionFraction: 1m));
        var entry = await created.Content.ReadFromJsonAsync<JsonElement>();

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-09", grams = 150m, portionFraction = (decimal?)null });

        var updated = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(150m, updated.Dec("grams"));
        Assert.Equal(JsonValueKind.Null, updated.GetProperty("portionFraction").ValueKind);
        Assert.Equal(300m, updated.Dec("kcal"));
    }

    [Fact]
    public async Task ChangingDateMovesEntryBetweenDays()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Apple {Api.Token()}", b => b["kcal"] = 52m);
        var entry = await Api.LogGramsAsync(client, food.Id(), 180m, "2026-10-10");
        var id = entry.GetProperty("id").GetGuid();

        using var response = await client.PutAsJsonAsync($"/api/entries/{id}",
            new { date = "2026-10-11", grams = (decimal?)null, portionFraction = (decimal?)null });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Null(FindEntry(await DayAsync(client, "2026-10-10"), id));
        var moved = FindEntry(await DayAsync(client, "2026-10-11"), id)!.Value;
        Assert.Equal(180m, moved.Dec("grams"));
        Assert.Equal(93.6m, moved.Dec("kcal"));
    }

    [Fact]
    public async Task ArchivingAFoodKeepsItsEntriesReadable()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Old muesli {Api.Token()}");
        var entry = await Api.LogGramsAsync(client, food.Id(), 50m, "2026-10-12");

        using var archive = await client.DeleteAsync(new Uri($"/api/foods/{food.Id()}", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NoContent, archive.StatusCode);

        var stored = FindEntry(await DayAsync(client, "2026-10-12"), entry.GetProperty("id").GetGuid())!.Value;
        Assert.Equal(55m, stored.Dec("kcal"));
        var archived = await Api.GetJsonAsync(client, $"/api/foods/{food.Id()}");
        Assert.True(archived.GetProperty("isArchived").GetBoolean());

        // An existing entry keeps working; a new entry for the archived food does not.
        using var edit = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-12", grams = 60m, portionFraction = (decimal?)null });
        Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
        using var create = await client.PostAsJsonAsync("/api/entries", EntryBody(Guid.NewGuid(), "2026-10-12", food.Id(), grams: 50m));
        Assert.Contains("foodId", await Api.ErrorKeysAsync(create));
    }

    [Fact]
    public async Task DayTotalsEqualSumOfEntries()
    {
        using var client = factory.CreateClient();
        const string date = "2026-10-13";
        var oats = await Api.CreateFoodAsync(client, $"Oats {Api.Token()}", b =>
        {
            b["kcal"] = 366m;
            b["protein"] = 11.9m;
            b["fat"] = 7.2m;
            b["carbs"] = 59.5m;
        });
        var milk = await Api.CreateFoodAsync(client, $"Milk 2.5% {Api.Token()}", b =>
        {
            b["kcal"] = 52m;
            b["protein"] = 2.8m;
            b["fat"] = 2.5m;
            b["carbs"] = 4.7m;
        });
        await Api.LogGramsAsync(client, oats.Id(), 60m, date);
        await Api.LogGramsAsync(client, milk.Id(), 200m, date);
        await Api.LogGramsAsync(client, oats.Id(), 35.5m, date);

        var day = await DayAsync(client, date);

        Assert.Equal(date, day.GetProperty("date").GetString());
        var entries = day.GetProperty("entries").EnumerateArray().ToList();
        Assert.Equal(3, entries.Count);
        foreach (var field in new[] { "kcal", "protein", "fat", "carbs" })
        {
            Assert.Equal(entries.Sum(e => e.Dec(field)), day.GetProperty("totals").Dec(field));
        }

        Assert.Equal(219.6m + 104m + 129.9m, day.GetProperty("totals").Dec("kcal"));
        Assert.Equal([60m, 200m, 35.5m], entries.Select(e => e.Dec("grams")));
    }

    [Fact]
    public async Task DateOnlyEditAfterPortionWeightChangeKeepsGrams()
    {
        using var client = factory.CreateClient();
        var name = $"Burrito {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, TeriyakiBowl);
        using var created = await client.PostAsJsonAsync("/api/entries", EntryBody(Guid.NewGuid(), "2026-10-14", food.Id(), portionFraction: 0.5m));
        var entry = await created.Content.ReadFromJsonAsync<JsonElement>();
        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, b =>
        {
            TeriyakiBowl(b);
            b["standardPortionGrams"] = 250m;
        }));
        foodUpdate.EnsureSuccessStatusCode();

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-15", grams = (decimal?)null, portionFraction = (decimal?)null });

        var updated = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("2026-10-15", updated.GetProperty("date").GetString());
        Assert.Equal(100m, updated.Dec("grams"));
        Assert.Equal(0.5m, updated.Dec("portionFraction"));
        Assert.Equal(200m, updated.Dec("kcal"));
    }

    [Fact]
    public async Task FractionEditOnFoodWithoutStandardPortionIsRejected()
    {
        using var client = factory.CreateClient();
        var name = $"Pizza slice {Api.Token()}";
        var food = await Api.CreateFoodAsync(client, name, b =>
        {
            b["kcal"] = 266m;
            b["standardPortionGrams"] = 120m;
        });
        var entry = await Api.LogGramsAsync(client, food.Id(), 120m, "2026-10-16");
        using var foodUpdate = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, b => b["kcal"] = 266m));
        foodUpdate.EnsureSuccessStatusCode();

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-10-16", grams = (decimal?)null, portionFraction = 0.5m });

        Assert.Contains("portionFraction", await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task ParallelPostsWithSameIdCreateOneRow()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Banana {Api.Token()}", b => b["kcal"] = 89m);
        var id = Guid.NewGuid();
        var body = EntryBody(id, "2026-10-17", food.Id(), grams: 120m);

        var responses = await Task.WhenAll(
            client.PostAsJsonAsync("/api/entries", body),
            client.PostAsJsonAsync("/api/entries", body));

        try
        {
            Assert.Equal(
                [HttpStatusCode.Created, HttpStatusCode.OK],
                responses.Select(r => r.StatusCode).OrderByDescending(s => (int)s == 201).ToArray());
            Assert.Equal(await responses[0].Content.ReadAsStringAsync(), await responses[1].Content.ReadAsStringAsync());
        }
        finally
        {
            foreach (var response in responses)
            {
                response.Dispose();
            }
        }

        var day = await DayAsync(client, "2026-10-17");
        Assert.Single(day.GetProperty("entries").EnumerateArray(), e => e.GetProperty("id").GetGuid() == id);
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal(1, (await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.FoodId == food.Id())).UseCount);
    }

    [Fact]
    public async Task ParallelEntriesForOneFoodEachCountAsAUse()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Tea with milk {Api.Token()}", b => b["kcal"] = 40m);

        var responses = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ =>
            client.PostAsJsonAsync("/api/entries", EntryBody(Guid.NewGuid(), "2026-10-19", food.Id(), grams: 250m))));
        foreach (var response in responses)
        {
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            response.Dispose();
        }

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var stored = await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.FoodId == food.Id());
        Assert.Equal(4, stored.UseCount);
        Assert.NotNull(stored.LastUsedAt);
    }

    [Fact]
    public async Task LastUsedAtDoesNotMoveBack()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Green tea {Api.Token()}", b => b["kcal"] = 1m);
        // Stands in for a newer entry of this user that committed first.
        var later = DateTime.UtcNow.AddMinutes(5);
        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
            db.FoodUserStates.Add(new FoodUserState { FoodId = food.Id(), UseCount = 1, LastUsedAt = later });
            await db.SaveChangesAsync();
        }

        await Api.LogGramsAsync(client, food.Id(), 200m, "2026-10-20");

        using (var scope = factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
            var stored = await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.FoodId == food.Id());
            Assert.Equal(later, stored.LastUsedAt);
            Assert.Equal(2, stored.UseCount);
        }
    }

    [Fact]
    public async Task DeleteRemovesEntry()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Cookie {Api.Token()}", b => b["kcal"] = 450m);
        var entry = await Api.LogGramsAsync(client, food.Id(), 25m, "2026-10-18");
        var id = entry.GetProperty("id").GetGuid();

        using var deleted = await client.DeleteAsync(new Uri($"/api/entries/{id}", UriKind.Relative));
        using var again = await client.DeleteAsync(new Uri($"/api/entries/{id}", UriKind.Relative));

        Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, again.StatusCode);
        Assert.Null(FindEntry(await DayAsync(client, "2026-10-18"), id));
    }
}
