using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

public sealed class FoodSearchTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static List<string> Names(JsonElement results) =>
        results.EnumerateArray().Select(r => r.GetProperty("name").GetString()!).ToList();

    private static async Task<List<string>> SearchAsync(HttpClient client, string q, int limit = 20) =>
        Names(await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(q)}&limit={limit}"));

    [Fact]
    public async Task FavouriteRanksAboveNonFavourite()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"{token} plain yogurt");
        await Api.CreateFoodAsync(client, $"Greek {token} yogurt", b => b["isFavorite"] = true);

        var names = await SearchAsync(client, token);

        Assert.Equal([$"Greek {token} yogurt", $"{token} plain yogurt"], names);
    }

    [Fact]
    public async Task PrefixRanksAboveContains()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"Cherry {token} pie");
        await Api.CreateFoodAsync(client, $"{token} apple pie");

        var names = await SearchAsync(client, token);

        Assert.Equal([$"{token} apple pie", $"Cherry {token} pie"], names);
    }

    [Fact]
    public async Task HigherUseCountRanksAboveLower()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        // The busier food sorts later by name and was not used last, so only UseCount puts it first.
        var often = await Api.CreateFoodAsync(client, $"{token} rice");
        var rarely = await Api.CreateFoodAsync(client, $"{token} oats");
        await Api.LogGramsAsync(client, often.Id(), 150m);
        await Api.LogGramsAsync(client, often.Id(), 150m);
        await Api.LogGramsAsync(client, rarely.Id(), 60m);

        var names = await SearchAsync(client, token);

        Assert.Equal([$"{token} rice", $"{token} oats"], names);
    }

    [Fact]
    public async Task MoreRecentlyUsedRanksAboveOlderWithSameUseCount()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var older = await Api.CreateFoodAsync(client, $"{token} cottage cheese");
        var newer = await Api.CreateFoodAsync(client, $"{token} kefir");
        await Api.CreateFoodAsync(client, $"{token} apple");
        await Api.LogGramsAsync(client, older.Id(), 200m);
        await Api.LogGramsAsync(client, newer.Id(), 250m);

        var names = await SearchAsync(client, token);

        Assert.Equal([$"{token} kefir", $"{token} cottage cheese", $"{token} apple"], names);
    }

    [Fact]
    public async Task CyrillicMatchIsCaseInsensitive()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"Сырники {token}");
        await Api.CreateFoodAsync(client, $"Ёжики {token}");

        Assert.Equal([$"Сырники {token}"], await SearchAsync(client, $"сЫРники {token}"));
        Assert.Equal([$"Ёжики {token}"], await SearchAsync(client, $"ежики {token}"));
    }

    [Fact]
    public async Task MatchesOnManufacturerName()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        using var created = await client.PostAsJsonAsync("/api/manufacturers", new { name = $"Danone {token}" });
        var manufacturer = await created.Content.ReadFromJsonAsync<JsonElement>();
        await Api.CreateFoodAsync(client, "Greek yogurt 2%", b => b["manufacturerId"] = manufacturer.Id());

        var results = await Api.GetJsonAsync(client, $"/api/foods?q=danone%20{token}");

        var item = Assert.Single(results.EnumerateArray());
        Assert.Equal("Greek yogurt 2%", item.GetProperty("name").GetString());
        Assert.Equal(manufacturer.Id(), item.GetProperty("manufacturerId").GetInt32());
        Assert.Equal($"Danone {token}", item.GetProperty("manufacturerName").GetString());
    }

    [Fact]
    public async Task ArchivingManufacturerKeepsItOnItsFoods()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        using var created = await client.PostAsJsonAsync("/api/manufacturers", new { name = $"Prostokvashino {token}" });
        var manufacturer = await created.Content.ReadFromJsonAsync<JsonElement>();
        await Api.CreateFoodAsync(client, $"{token} kefir 2.5%", b => b["manufacturerId"] = manufacturer.Id());
        using var archive = await client.DeleteAsync(new Uri($"/api/manufacturers/{manufacturer.Id()}", UriKind.Relative));
        archive.EnsureSuccessStatusCode();

        var results = await Api.GetJsonAsync(client, $"/api/foods?q={token}");

        var item = Assert.Single(results.EnumerateArray());
        Assert.Equal(manufacturer.Id(), item.GetProperty("manufacturerId").GetInt32());
        Assert.Equal($"Prostokvashino {token}", item.GetProperty("manufacturerName").GetString());
    }

    [Fact]
    public async Task ArchivedFoodsAreExcluded()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var archived = await Api.CreateFoodAsync(client, $"{token} old bread");
        await Api.CreateFoodAsync(client, $"{token} fresh bread");
        using var response = await client.DeleteAsync(new Uri($"/api/foods/{archived.Id()}", UriKind.Relative));
        response.EnsureSuccessStatusCode();

        Assert.Equal([$"{token} fresh bread"], await SearchAsync(client, token));
    }

    [Fact]
    public async Task EmptyQueryReturnsFavouritesAndRecent()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"{token} buckwheat", b => b["isFavorite"] = true);
        var recent = await Api.CreateFoodAsync(client, $"{token} cottage cheese");
        await Api.LogGramsAsync(client, recent.Id(), 200m);

        var results = await Api.GetJsonAsync(client, "/api/foods?q=&limit=50");
        var names = Names(results);

        Assert.Contains($"{token} buckwheat", names);
        Assert.Contains($"{token} cottage cheese", names);
        // Favourites come before everything else.
        var favourites = results.EnumerateArray().TakeWhile(r => r.GetProperty("isFavorite").GetBoolean()).Count();
        Assert.True(results.EnumerateArray().Skip(favourites).All(r => !r.GetProperty("isFavorite").GetBoolean()));
    }

    [Fact]
    public async Task PercentSignIsMatchedLiterally()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"{token} sour cream 20%");
        await Api.CreateFoodAsync(client, $"{token} sour cream 200 g");
        await Api.CreateFoodAsync(client, $"{token} cream 2 percent");

        var names = await SearchAsync(client, "20%", 50);

        Assert.Contains($"{token} sour cream 20%", names);
        Assert.All(names, n => Assert.Contains("20%", n, StringComparison.Ordinal));
    }

    [Fact]
    public async Task ResultsIncludePortions()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await Api.CreateFoodAsync(client, $"{token} rye bread", b => b["portions"] = new[] { new { id = (int?)null, name = "slice", grams = 30m } });

        var results = await Api.GetJsonAsync(client, $"/api/foods?q={token}");

        var portion = Assert.Single(Assert.Single(results.EnumerateArray()).GetProperty("portions").EnumerateArray());
        Assert.Equal("slice", portion.GetProperty("name").GetString());
        Assert.Equal(30m, portion.Dec("grams"));
    }
}
