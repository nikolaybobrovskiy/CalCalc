using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace CalCalc.Server.Tests;

/// <summary>
/// Design item 16a: for each numeric rule, one everyday value just inside and one just
/// outside the limit; plus the structural rules and the camelCase JSON-path error keys.
/// </summary>
public sealed class ValidationTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static async Task<HttpResponseMessage> PostFoodAsync(HttpClient client, Action<Dictionary<string, object?>> change) =>
        await client.PostAsJsonAsync("/api/foods", Api.FoodBody($"Food {Api.Token()}", change));

    private async Task AssertFoodAcceptedAsync(Action<Dictionary<string, object?>> change)
    {
        using var client = factory.CreateClient();
        using var response = await PostFoodAsync(client, change);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
    }

    private async Task AssertFoodRejectedAsync(string key, Action<Dictionary<string, object?>> change)
    {
        using var client = factory.CreateClient();
        using var response = await PostFoodAsync(client, change);
        Assert.Contains(key, await Api.ErrorKeysAsync(response));
    }

    private static async Task<HttpResponseMessage> PostEntryAsync(HttpClient client, object body) =>
        await client.PostAsJsonAsync("/api/entries", body);

    private static async Task<int> CreateBowlAsync(HttpClient client) =>
        (await Api.CreateFoodAsync(client, $"Bowl {Api.Token()}", b =>
        {
            b["basis"] = "PerPortion";
            b["kcal"] = 400m;
            b["standardPortionGrams"] = 200m;
        })).Id();

    private static object GramsEntry(int foodId, decimal grams) =>
        new { id = Guid.NewGuid(), date = "2026-11-01", foodId, newFood = (object?)null, grams, portionFraction = (decimal?)null };

    private static object FractionEntry(int foodId, decimal fraction) =>
        new { id = Guid.NewGuid(), date = "2026-11-01", foodId, newFood = (object?)null, grams = (decimal?)null, portionFraction = fraction };

    [Theory]
    [InlineData(0.5, true)]
    [InlineData(0, false)]
    [InlineData(5000, true)]
    [InlineData(5000.1, false)]
    [InlineData(150.5, true)]
    [InlineData(150.55, false)]
    public async Task EntryGrams(decimal grams, bool accepted)
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Rice {Api.Token()}");

        using var response = await PostEntryAsync(client, GramsEntry(food.Id(), grams));

        if (accepted)
        {
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        }
        else
        {
            Assert.Equal(["grams"], await Api.ErrorKeysAsync(response));
        }
    }

    [Theory]
    [InlineData(0.25, true)]
    [InlineData(0, false)]
    [InlineData(10, true)]
    [InlineData(10.5, false)]
    public async Task EntryPortionFraction(decimal fraction, bool accepted)
    {
        using var client = factory.CreateClient();
        var foodId = await CreateBowlAsync(client);

        using var response = await PostEntryAsync(client, FractionEntry(foodId, fraction));

        if (accepted)
        {
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        }
        else
        {
            Assert.Equal(["portionFraction"], await Api.ErrorKeysAsync(response));
        }
    }

    [Fact]
    public async Task EntryUpdateGramsLimit()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Soup {Api.Token()}");
        var entry = await Api.LogGramsAsync(client, food.Id(), 300m);
        var url = $"/api/entries/{entry.GetProperty("id").GetGuid()}";

        using var inside = await client.PutAsJsonAsync(url, new { date = "2026-11-01", grams = 5000m, portionFraction = (decimal?)null });
        using var outside = await client.PutAsJsonAsync(url, new { date = "2026-11-01", grams = 5000.1m, portionFraction = (decimal?)null });

        Assert.Equal(HttpStatusCode.OK, inside.StatusCode);
        Assert.Equal(["grams"], await Api.ErrorKeysAsync(outside));
    }

    [Fact]
    public Task NutritionZeroIsAccepted() => AssertFoodAcceptedAsync(b => b["fat"] = 0m);

    [Fact]
    public Task NegativeNutritionIsRejected() => AssertFoodRejectedAsync("fat", b => b["fat"] = -0.1m);

    [Fact]
    public Task NutritionWithOneDecimalIsAccepted() => AssertFoodAcceptedAsync(b => b["protein"] = 4.5m);

    [Fact]
    public Task NutritionWithTwoDecimalsIsRejected() => AssertFoodRejectedAsync("protein", b => b["protein"] = 4.55m);

    [Fact]
    public Task KcalAtLimitIsAccepted() => AssertFoodAcceptedAsync(b => b["kcal"] = 950m);

    [Fact]
    public Task KcalOverLimitIsRejected() => AssertFoodRejectedAsync("kcal", b => b["kcal"] = 950.1m);

    [Fact]
    public Task PerPortionKcalAtLimitIsAccepted() => AssertFoodAcceptedAsync(b =>
    {
        b["basis"] = "PerPortion";
        b["kcal"] = 475m;
        b["standardPortionGrams"] = 50m;
    });

    [Fact]
    public Task PerPortionKcalOverLimitIsRejected() => AssertFoodRejectedAsync("kcal", b =>
    {
        b["basis"] = "PerPortion";
        b["kcal"] = 476m;
        b["standardPortionGrams"] = 50m;
    });

    [Fact]
    public Task MacrosAtLimitAreAccepted() => AssertFoodAcceptedAsync(b =>
    {
        b["protein"] = 30m;
        b["fat"] = 30m;
        b["carbs"] = 40m;
    });

    [Fact]
    public Task MacrosOverLimitAreRejected() => AssertFoodRejectedAsync("carbs", b =>
    {
        b["protein"] = 30m;
        b["fat"] = 30m;
        b["carbs"] = 40.1m;
    });

    [Fact]
    public Task StandardPortionAtLimitIsAccepted() => AssertFoodAcceptedAsync(b => b["standardPortionGrams"] = 5000m);

    [Fact]
    public Task StandardPortionOverLimitIsRejected() => AssertFoodRejectedAsync("standardPortionGrams", b => b["standardPortionGrams"] = 5000.1m);

    [Fact]
    public Task PerPortionWithoutStandardPortionIsRejected() => AssertFoodRejectedAsync("standardPortionGrams", b => b["basis"] = "PerPortion");

    [Fact]
    public Task NameAtLimitIsAccepted() => AssertFoodAcceptedAsync(b => b["name"] = new string('a', 191) + Api.Token());

    [Fact]
    public Task NameOverLimitIsRejected() => AssertFoodRejectedAsync("name", b => b["name"] = new string('a', 192) + Api.Token());

    [Fact]
    public Task MissingNameIsRejected() => AssertFoodRejectedAsync("name", b => b["name"] = "  ");

    [Fact]
    public Task PortionAtLimitsIsAccepted() => AssertFoodAcceptedAsync(b =>
        b["portions"] = new[] { new { id = (int?)null, name = new string('p', 50), grams = 5000m } });

    [Fact]
    public Task PortionNameOverLimitIsRejected() => AssertFoodRejectedAsync("portions[0].name", b =>
        b["portions"] = new[] { new { id = (int?)null, name = new string('p', 51), grams = 30m } });

    [Fact]
    public Task PortionGramsOverLimitIsRejected() => AssertFoodRejectedAsync("portions[0].grams", b =>
        b["portions"] = new[] { new { id = (int?)null, name = "slice", grams = 5000.1m } });

    [Fact]
    public Task PortionGramsZeroIsRejected() => AssertFoodRejectedAsync("portions[0].grams", b =>
        b["portions"] = new[] { new { id = (int?)null, name = "slice", grams = 0m } });

    [Fact]
    public Task DuplicatePortionNameAfterNormalisationIsRejected() => AssertFoodRejectedAsync("portions[1].name", b =>
        b["portions"] = new[]
        {
            new { id = (int?)null, name = "Slice", grams = 30m },
            new { id = (int?)null, name = " slice ", grams = 40m },
        });

    [Fact]
    public Task UnknownEnumValueIsRejected() => AssertFoodRejectedAsync("basis", b => b["basis"] = "PerCup");

    [Fact]
    public Task NumericEnumValueIsRejected() => AssertFoodRejectedAsync("source", b => b["source"] = 1);

    [Fact]
    public Task WrongValueTypeIsRejected() => AssertFoodRejectedAsync("kcal", b => b["kcal"] = "a lot");

    [Theory]
    [InlineData("Label, Estimate")]
    [InlineData("Manual, Label")]
    [InlineData("1")]
    public async Task CombinedOrNumericEnumTextIsRejectedAndNothingIsSaved(string source)
    {
        using var client = factory.CreateClient();
        var name = $"Label food {Api.Token()}";

        using var response = await client.PostAsJsonAsync("/api/foods", Api.FoodBody(name, b => b["source"] = source));

        Assert.Equal(["source"], await Api.ErrorKeysAsync(response));
        Assert.Empty((await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(name)}")).EnumerateArray());
    }

    [Fact]
    public async Task FractionGivingTooManyGramsIsRejectedAndLeavesNoFood()
    {
        using var client = factory.CreateClient();
        var name = $"Family pizza {Api.Token()}";
        var newFood = Api.FoodBody(name, b =>
        {
            b["basis"] = "PerPortion";
            b["kcal"] = 1500m;
            b["standardPortionGrams"] = 600m;
        });

        // 9 × 600 g = 5400 g, over the 5000 g limit.
        using var response = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = (int?)null, newFood, grams = (decimal?)null, portionFraction = 9m });

        Assert.Equal(["portionFraction"], await Api.ErrorKeysAsync(response));
        Assert.Empty((await Api.GetJsonAsync(client, $"/api/foods?q={Uri.EscapeDataString(name)}")).EnumerateArray());
    }

    [Fact]
    public async Task FractionEditGivingTooManyGramsIsRejected()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Party lasagne {Api.Token()}", b =>
        {
            b["basis"] = "PerPortion";
            b["kcal"] = 900m;
            b["standardPortionGrams"] = 600m;
        });
        var entry = await Api.LogGramsAsync(client, food.Id(), 300m);
        var url = $"/api/entries/{entry.GetProperty("id").GetGuid()}";

        using var inside = await client.PutAsJsonAsync(url, new { date = "2026-11-01", grams = (decimal?)null, portionFraction = 8m });
        using var outside = await client.PutAsJsonAsync(url, new { date = "2026-11-01", grams = (decimal?)null, portionFraction = 9m });

        Assert.Equal(HttpStatusCode.OK, inside.StatusCode);
        Assert.Equal(["portionFraction"], await Api.ErrorKeysAsync(outside));
    }

    [Fact]
    public Task HugePerPortionKcalIsAFieldError() => AssertFoodRejectedAsync("kcal", b =>
    {
        b["basis"] = "PerPortion";
        b["kcal"] = decimal.MaxValue;
        b["standardPortionGrams"] = 50m;
    });

    [Fact]
    public async Task HugeMacrosInNewFoodAreFieldErrors()
    {
        using var client = factory.CreateClient();
        var newFood = Api.FoodBody($"Huge {Api.Token()}", b =>
        {
            b["protein"] = decimal.MaxValue;
            b["fat"] = decimal.MaxValue;
        });

        using var response = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = (int?)null, newFood, grams = 100m, portionFraction = (decimal?)null });

        var keys = await Api.ErrorKeysAsync(response);
        Assert.Contains("newFood.protein", keys);
        Assert.Contains("newFood.fat", keys);
    }

    [Fact]
    public async Task BadSearchLimitIsAFieldError()
    {
        using var client = factory.CreateClient();
        using var response = await client.GetAsync(new Uri("/api/foods?q=rice&limit=abc", UriKind.Relative));
        Assert.Equal(["limit"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task BadDayDateIsAFieldError()
    {
        using var client = factory.CreateClient();
        using var response = await client.GetAsync(new Uri("/api/days/01.11.2026", UriKind.Relative));
        Assert.Equal(["date"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task UnmatchedApiRouteIsNotFoundWithCategory()
    {
        using var client = factory.CreateClient();
        using var response = await client.GetAsync(new Uri("/api/foods/abc", UriKind.Relative));

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("not_found", body.GetProperty("category").GetString());
    }

    [Fact]
    public Task UnknownManufacturerIsRejected() => AssertFoodRejectedAsync("manufacturerId", b => b["manufacturerId"] = 999_999);

    [Fact]
    public async Task ArchivedManufacturerIsRejectedForNewFood()
    {
        using var client = factory.CreateClient();
        using var created = await client.PostAsJsonAsync("/api/manufacturers", new { name = $"Closed bakery {Api.Token()}" });
        var manufacturerId = (await created.Content.ReadFromJsonAsync<JsonElement>()).Id();
        var food = await Api.CreateFoodAsync(client, $"Bun {Api.Token()}", b => b["manufacturerId"] = manufacturerId);
        using var archive = await client.DeleteAsync(new Uri($"/api/manufacturers/{manufacturerId}", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NoContent, archive.StatusCode);

        using var response = await PostFoodAsync(client, b => b["manufacturerId"] = manufacturerId);
        Assert.Contains("manufacturerId", await Api.ErrorKeysAsync(response));

        // The food that already uses it can still be edited.
        using var edit = await client.PutAsJsonAsync($"/api/foods/{food.Id()}",
            Api.FoodBody(food.GetProperty("name").GetString()!, b => b["manufacturerId"] = manufacturerId));
        Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
    }

    [Fact]
    public async Task UnknownFoodIdInBodyIsRejected()
    {
        using var client = factory.CreateClient();
        using var response = await PostEntryAsync(client, GramsEntry(999_999, 100m));
        Assert.Equal(["foodId"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task EntryNeedsExactlyOneFoodAndOneAmount()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Pear {Api.Token()}");

        using var noFood = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = (int?)null, newFood = (object?)null, grams = 100m, portionFraction = (decimal?)null });
        using var bothFoods = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = food.Id(), newFood = Api.FoodBody($"Pear 2 {Api.Token()}"), grams = 100m, portionFraction = (decimal?)null });
        using var noAmount = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = food.Id(), newFood = (object?)null, grams = (decimal?)null, portionFraction = (decimal?)null });
        using var bothAmounts = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = food.Id(), newFood = (object?)null, grams = 100m, portionFraction = 0.5m });

        Assert.Equal(["foodId"], await Api.ErrorKeysAsync(noFood));
        Assert.Equal(["foodId"], await Api.ErrorKeysAsync(bothFoods));
        Assert.Equal(["grams"], await Api.ErrorKeysAsync(noAmount));
        Assert.Equal(["grams"], await Api.ErrorKeysAsync(bothAmounts));
    }

    [Fact]
    public async Task EntryUpdateAcceptsAtMostOneAmount()
    {
        using var client = factory.CreateClient();
        var foodId = await CreateBowlAsync(client);
        var entry = await Api.LogGramsAsync(client, foodId, 100m);

        using var response = await client.PutAsJsonAsync($"/api/entries/{entry.GetProperty("id").GetGuid()}",
            new { date = "2026-11-01", grams = 100m, portionFraction = 0.5m });

        Assert.Equal(["grams"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task FractionOnFoodWithoutStandardPortionIsRejected()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, $"Plum {Api.Token()}");

        using var response = await PostEntryAsync(client, FractionEntry(food.Id(), 1m));

        Assert.Equal(["portionFraction"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task NestedErrorKeysUseCamelCaseJsonPath()
    {
        using var client = factory.CreateClient();
        var newFood = Api.FoodBody($"Sandwich {Api.Token()}", b =>
        {
            b["kcal"] = 1000m;
            b["portions"] = new[]
            {
                new { id = (int?)null, name = "half", grams = 90m },
                new { id = (int?)null, name = "whole", grams = 6000m },
            };
        });

        using var response = await PostEntryAsync(client,
            new { id = Guid.NewGuid(), date = "2026-11-01", foodId = (int?)null, newFood, grams = 180m, portionFraction = (decimal?)null });

        var keys = await Api.ErrorKeysAsync(response);
        Assert.Contains("newFood.kcal", keys);
        Assert.Contains("newFood.portions[1].grams", keys);
    }

    [Fact]
    public async Task BadValueInNestedBodyUsesItsJsonPath()
    {
        using var client = factory.CreateClient();
        const string json = """
            {"id":"6f1c2c3e-8d4b-4a51-9a49-1a2b3c4d5e6f","date":"2026-11-01","foodId":null,
             "newFood":{"name":"Toast","manufacturerId":null,"basis":"Per100g","kcal":250,"protein":8,"fat":3,"carbs":48,
               "standardPortionGrams":null,"isFavorite":false,"source":"Manual",
               "portions":[{"id":null,"name":"slice","grams":30},{"id":null,"name":"two","grams":"sixty"}]},
             "grams":60,"portionFraction":null}
            """;
        using var content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await client.PostAsync(new Uri("/api/entries", UriKind.Relative), content);

        Assert.Equal(["newFood.portions[1].grams"], await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task ValidationErrorIsAProblemDetails()
    {
        using var client = factory.CreateClient();
        using var response = await PostFoodAsync(client, b => b["kcal"] = -1m);

        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(400, body.GetProperty("status").GetInt32());
        Assert.False(string.IsNullOrEmpty(body.GetProperty("title").GetString()));
        Assert.False(string.IsNullOrEmpty(body.GetProperty("type").GetString()));
    }

    [Theory]
    [InlineData("GET", "/api/foods/999999")]
    [InlineData("PUT", "/api/foods/999999")]
    [InlineData("POST", "/api/foods/999999/favorite")]
    [InlineData("DELETE", "/api/foods/999999")]
    [InlineData("PUT", "/api/manufacturers/999999")]
    [InlineData("DELETE", "/api/manufacturers/999999")]
    [InlineData("PUT", "/api/entries/6f1c2c3e-8d4b-4a51-9a49-000000000000")]
    [InlineData("DELETE", "/api/entries/6f1c2c3e-8d4b-4a51-9a49-000000000000")]
    public async Task UnknownIdInPathIsNotFound(string method, string url)
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(new HttpMethod(method), url)
        {
            Content = JsonContent.Create(new { name = "Anything", date = "2026-11-01" }),
        };

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("not_found", body.GetProperty("category").GetString());
    }
}
