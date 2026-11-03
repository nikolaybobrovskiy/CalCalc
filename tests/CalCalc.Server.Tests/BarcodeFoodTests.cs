using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

/// <summary>
/// The barcode of a food through the older endpoints: validation, uniqueness among foods that are
/// not archived, clearing, and search by barcode (design items 66 and 68).
/// </summary>
public sealed class BarcodeFoodTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static Action<Dictionary<string, object?>> WithBarcode(string? barcode, Action<Dictionary<string, object?>>? more = null) =>
        b =>
        {
            b["barcode"] = barcode;
            more?.Invoke(b);
        };

    [Fact]
    public async Task CreateStoresTheBarcode()
    {
        using var client = factory.CreateClient();

        var food = await Api.CreateFoodAsync(client, "Yogurt " + Api.Token(), WithBarcode("4600605012345"));

        Assert.Equal("4600605012345", food.GetProperty("barcode").GetString());
        var loaded = await Api.GetJsonAsync(client, $"/api/foods/{food.Id()}");
        Assert.Equal("4600605012345", loaded.GetProperty("barcode").GetString());
    }

    [Fact]
    public async Task UpcAIsStoredAsThirteenDigits()
    {
        using var client = factory.CreateClient();

        var food = await Api.CreateFoodAsync(client, "Peanut butter " + Api.Token(), WithBarcode("036000291452"));

        Assert.Equal("0036000291452", food.GetProperty("barcode").GetString());
    }

    [Fact]
    public async Task WrongCheckDigitIsAnErrorOnBarcode()
    {
        using var client = factory.CreateClient();

        using var response = await client.PostAsJsonAsync("/api/foods", Api.FoodBody("Kefir " + Api.Token(), WithBarcode("4600605012346")));

        Assert.Equal(["Barcode check digit doesn't match: check the digits"], await Api.ErrorsAsync(response, "barcode"));
    }

    [Fact]
    public async Task NewFoodWithAnEntryUsesTheNewFoodBarcodeKey()
    {
        using var client = factory.CreateClient();

        using var response = await client.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2026-11-03",
            foodId = (int?)null,
            newFood = Api.FoodBody("Cheese " + Api.Token(), WithBarcode("46006050123")),
            grams = 30m,
            portionFraction = (decimal?)null,
        });

        Assert.Equal(["Barcode must be 8, 12 or 13 digits"], await Api.ErrorsAsync(response, "newFood.barcode"));
    }

    [Fact]
    public async Task NewFoodWithAnEntryCannotTakeABarcodeInUse()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var name = "Curd snack " + Api.Token();
        await Api.CreateFoodAsync(client, name, WithBarcode(code));

        using var response = await client.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2026-11-03",
            foodId = (int?)null,
            newFood = Api.FoodBody("Curd snack copy " + Api.Token(), WithBarcode(code)),
            grams = 40m,
            portionFraction = (decimal?)null,
        });

        Assert.Equal([$"{name} already has this barcode"], await Api.ErrorsAsync(response, "newFood.barcode"));
    }

    [Fact]
    public async Task SecondFoodWithTheSameCodeIsRejectedNamingTheFirst()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var manufacturer = await CreateManufacturerAsync(client, "Danone " + Api.Token());
        var name = "Activia " + Api.Token();
        await Api.CreateFoodAsync(client, name, WithBarcode(code, b => b["manufacturerId"] = manufacturer.Id));

        using var response = await client.PostAsJsonAsync("/api/foods", Api.FoodBody("Activia copy " + Api.Token(), WithBarcode(code)));

        Assert.Equal([$"{name} · {manufacturer.Name} already has this barcode"], await Api.ErrorsAsync(response, "barcode"));
    }

    [Fact]
    public async Task SameCodeIsAllowedAfterTheFirstFoodIsArchived()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var old = await Api.CreateFoodAsync(client, "Old recipe yogurt " + Api.Token(), WithBarcode(code));
        using (var archive = await client.DeleteAsync(new Uri($"/api/foods/{old.Id()}", UriKind.Relative)))
        {
            archive.EnsureSuccessStatusCode();
        }

        var fresh = await Api.CreateFoodAsync(client, "New recipe yogurt " + Api.Token(), WithBarcode(code));

        Assert.Equal(code, fresh.GetProperty("barcode").GetString());
        var archived = await Api.GetJsonAsync(client, $"/api/foods/{old.Id()}");
        Assert.Equal(code, archived.GetProperty("barcode").GetString());
    }

    [Fact]
    public async Task UpdateWithANullBarcodeClearsIt()
    {
        using var client = factory.CreateClient();
        var name = "Milk " + Api.Token();
        var food = await Api.CreateFoodAsync(client, name, WithBarcode(Api.NewEan13()));

        using var response = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", Api.FoodBody(name, WithBarcode(null)));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var updated = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(JsonValueKind.Null, updated.GetProperty("barcode").ValueKind);
    }

    [Fact]
    public async Task UpdateKeepingItsOwnBarcodeIsAllowed()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var food = await Api.CreateFoodAsync(client, "Sour cream " + Api.Token(), WithBarcode(code));

        using var response = await client.PutAsJsonAsync(
            $"/api/foods/{food.Id()}", Api.FoodBody("Sour cream 15% " + Api.Token(), WithBarcode(code)));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task SearchByBarcodeListsThatFoodFirstBeforeAFavourite()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var scanned = await Api.CreateFoodAsync(client, "Glazed curd bar " + Api.Token(), WithBarcode(code));
        // A favourite whose name contains the digits would come first in a plain name search.
        var favourite = await Api.CreateFoodAsync(client, $"Note {code} " + Api.Token(), b => b["isFavorite"] = true);

        var results = (await Api.GetJsonAsync(client, $"/api/foods?q={code}")).EnumerateArray().ToArray();

        Assert.Equal([scanned.Id(), favourite.Id()], results.Select(r => r.Id()));
        Assert.Equal(code, results[0].GetProperty("barcode").GetString());
    }

    [Fact]
    public async Task SearchByACodeNoFoodHasReturnsNameMatchesOnly()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var named = await Api.CreateFoodAsync(client, $"Receipt {code} " + Api.Token());

        var results = (await Api.GetJsonAsync(client, $"/api/foods?q={code}")).EnumerateArray().ToArray();

        Assert.Equal([named.Id()], results.Select(r => r.Id()));
    }

    [Fact]
    public async Task DatabaseIndexStopsADuplicateTheChecksMissedAndIgnoresArchivedFoods()
    {
        var code = Api.NewEan13();
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Food NewFood(string name, bool archived) => new()
        {
            Name = name + " " + Api.Token(),
            Basis = NutritionBasis.Per100g,
            Kcal = 60m,
            Protein = 3m,
            Fat = 2m,
            Carbs = 7m,
            Source = FoodSource.Manual,
            Barcode = code,
            IsArchived = archived,
        };

        db.Foods.Add(NewFood("Archived ayran", archived: true));
        db.Foods.Add(NewFood("Ayran", archived: false));
        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();

        db.Foods.Add(NewFood("Ayran copy", archived: false));
        var error = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        Assert.True(DbErrors.IsBarcodeViolation(error));
    }

    [Fact]
    public async Task ParallelRepeatsOfANewFoodEntryWithABarcodeStoreItOnce()
    {
        // A phone that retries before the first answer arrives sends the same request twice; the
        // later one must answer like a repeat, not with "already has this barcode".
        using var client = factory.CreateClient();
        for (var round = 0; round < 5; round++)
        {
            var id = Guid.NewGuid();
            var body = new
            {
                id,
                date = "2026-11-03",
                foodId = (int?)null,
                newFood = Api.FoodBody("Snickers " + Api.Token(), WithBarcode(Api.NewEan13())),
                grams = 50m,
                portionFraction = (decimal?)null,
            };

            var responses = await Task.WhenAll(
                client.PostAsJsonAsync("/api/entries", body),
                client.PostAsJsonAsync("/api/entries", body));

            Assert.All(responses, r => Assert.Contains(r.StatusCode, new[] { HttpStatusCode.Created, HttpStatusCode.OK }));
            foreach (var response in responses)
            {
                Assert.Equal(id, (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetGuid());
                response.Dispose();
            }
        }
    }

    private static async Task<(int Id, string Name)> CreateManufacturerAsync(HttpClient client, string name)
    {
        using var response = await client.PostAsJsonAsync("/api/manufacturers", new { name });
        response.EnsureSuccessStatusCode();
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        return (body.Id(), body.GetProperty("name").GetString()!);
    }
}
