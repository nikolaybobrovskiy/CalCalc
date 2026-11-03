using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

/// <summary>Small helpers for calling the API in integration tests.</summary>
internal static class Api
{
    /// <summary>A short unique word, so tests in one database do not see each other's foods.</summary>
    public static string Token() => "t" + Guid.NewGuid().ToString("N")[..8];

    /// <summary>A food body with everyday values; override fields through <paramref name="change"/>.</summary>
    public static Dictionary<string, object?> FoodBody(string name, Action<Dictionary<string, object?>>? change = null)
    {
        var body = new Dictionary<string, object?>
        {
            ["name"] = name,
            ["manufacturerId"] = null,
            ["basis"] = "Per100g",
            ["kcal"] = 110m,
            ["protein"] = 4.2m,
            ["fat"] = 1.1m,
            ["carbs"] = 21.3m,
            ["standardPortionGrams"] = null,
            ["isFavorite"] = false,
            ["source"] = "Manual",
            ["portions"] = Array.Empty<object>(),
        };
        change?.Invoke(body);
        return body;
    }

    public static async Task<JsonElement> CreateFoodAsync(HttpClient client, Dictionary<string, object?> body)
    {
        using var response = await client.PostAsJsonAsync("/api/foods", body);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<JsonElement> CreateFoodAsync(HttpClient client, string name, Action<Dictionary<string, object?>>? change = null) =>
        await CreateFoodAsync(client, FoodBody(name, change));

    /// <summary>Logs grams of a food on a date and returns the entry view.</summary>
    public static async Task<JsonElement> LogGramsAsync(HttpClient client, int foodId, decimal grams, string date = "2026-11-01")
    {
        using var response = await client.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date,
            foodId,
            newFood = (object?)null,
            grams,
            portionFraction = (decimal?)null,
        });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static async Task<JsonElement> GetJsonAsync(HttpClient client, string url)
    {
        using var response = await client.GetAsync(new Uri(url, UriKind.Relative));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    /// <summary>The error keys of a validation problem response, after checking it is a 400.</summary>
    public static async Task<HashSet<string>> ErrorKeysAsync(HttpResponseMessage response)
    {
        ArgumentNullException.ThrowIfNull(response);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return body.GetProperty("errors").EnumerateObject().Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
    }

    /// <summary>
    /// A fresh, valid EAN-13 that looks like a Russian product code (<c>460…</c>), so tests in one
    /// database don't take each other's barcodes.
    /// </summary>
    public static string NewEan13()
    {
        var body = "460" + Random.Shared.NextInt64(0, 1_000_000_000).ToString("D9", System.Globalization.CultureInfo.InvariantCulture);
        var sum = 0;
        for (var i = 0; i < 12; i++)
        {
            sum += (body[i] - '0') * (i % 2 == 0 ? 1 : 3);
        }

        return body + ((10 - (sum % 10)) % 10).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <summary>The messages of one key of a validation problem response, after checking it is a 400.</summary>
    public static async Task<string[]> ErrorsAsync(HttpResponseMessage response, string key)
    {
        ArgumentNullException.ThrowIfNull(response);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return body.GetProperty("errors").GetProperty(key).EnumerateArray().Select(e => e.GetString()!).ToArray();
    }

    public static int Id(this JsonElement element) => element.GetProperty("id").GetInt32();

    public static decimal Dec(this JsonElement element, string name) => element.GetProperty(name).GetDecimal();
}
