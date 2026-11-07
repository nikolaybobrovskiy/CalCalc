using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

/// <summary>
/// The sync API: <c>GET /api/sync/pull</c> and <c>POST /api/sync/push</c>. Tests in this class share
/// one database, so each reads changes from the cursor it took at its start and uses its own ids.
/// </summary>
public sealed class SyncTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private const string Today = "2026-11-02";

    private static readonly DateTime T0 = new(2026, 11, 2, 8, 0, 0, DateTimeKind.Utc);

    // ---- builders -------------------------------------------------------------------------

    private static string Time(DateTime time) => time.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", System.Globalization.CultureInfo.InvariantCulture);

    private static Dictionary<string, object?> Op(string type, DateTime editedAt, Guid? opId = null) => new()
    {
        ["opId"] = opId ?? Guid.NewGuid(),
        ["type"] = type,
        ["editedAt"] = Time(editedAt),
        ["manufacturer"] = null,
        ["food"] = null,
        ["entry"] = null,
        ["entryId"] = null,
    };

    private static Dictionary<string, object?> ManufacturerOp(Guid uid, string name, DateTime editedAt, bool isArchived = false)
    {
        var op = Op("UpsertManufacturer", editedAt);
        op["manufacturer"] = new { uid, name, isArchived };
        return op;
    }

    private static Dictionary<string, object?> FoodState(Guid uid, string name, Action<Dictionary<string, object?>>? change = null)
    {
        var food = new Dictionary<string, object?>
        {
            ["uid"] = uid,
            ["name"] = name,
            ["manufacturerUid"] = null,
            ["basis"] = "Per100g",
            ["kcal"] = 110m,
            ["protein"] = 4.2m,
            ["fat"] = 1.1m,
            ["carbs"] = 21.3m,
            ["standardPortionGrams"] = null,
            ["isFavorite"] = false,
            ["isArchived"] = false,
            ["source"] = "Manual",
            ["portions"] = Array.Empty<object>(),
        };
        change?.Invoke(food);
        return food;
    }

    private static Dictionary<string, object?> FoodOp(Dictionary<string, object?> food, DateTime editedAt)
    {
        var op = Op("UpsertFood", editedAt);
        op["food"] = food;
        return op;
    }

    /// <summary>A grams entry with the per-100 g snapshot of the default food (110 / 4.2 / 1.1 / 21.3).</summary>
    private static Dictionary<string, object?> GramsEntry(Guid id, Guid foodUid, string foodName, decimal grams, string date = Today)
    {
        return new Dictionary<string, object?>
        {
            ["id"] = id,
            ["date"] = date,
            ["kind"] = "Food",
            ["foodUid"] = foodUid,
            ["foodName"] = foodName,
            ["grams"] = grams,
            ["portionFraction"] = null,
            ["kcalPer100g"] = 110m,
            ["proteinPer100g"] = 4.2m,
            ["fatPer100g"] = 1.1m,
            ["carbsPer100g"] = 21.3m,
            ["kcalPerPortion"] = null,
            ["proteinPerPortion"] = null,
            ["fatPerPortion"] = null,
            ["carbsPerPortion"] = null,
            ["quick"] = null,
        };
    }

    private static Dictionary<string, object?> QuickEntry(Guid id, decimal kcal, string date = Today, string? note = null)
    {
        return new Dictionary<string, object?>
        {
            ["id"] = id,
            ["date"] = date,
            ["kind"] = "Quick",
            ["foodUid"] = null,
            ["foodName"] = null,
            ["grams"] = null,
            ["portionFraction"] = null,
            ["kcalPer100g"] = null,
            ["proteinPer100g"] = null,
            ["fatPer100g"] = null,
            ["carbsPer100g"] = null,
            ["kcalPerPortion"] = null,
            ["proteinPerPortion"] = null,
            ["fatPerPortion"] = null,
            ["carbsPerPortion"] = null,
            ["quick"] = new { kcal, protein = 20m, fat = (decimal?)null, carbs = 50m, note },
        };
    }

    private static Dictionary<string, object?> EntryOp(Dictionary<string, object?> entry, DateTime editedAt)
    {
        var op = Op("UpsertEntry", editedAt);
        op["entry"] = entry;
        return op;
    }

    private static Dictionary<string, object?> DeleteOp(Guid entryId, DateTime editedAt)
    {
        var op = Op("DeleteEntry", editedAt);
        op["entryId"] = entryId;
        return op;
    }

    private static async Task<JsonElement[]> PushAsync(HttpClient client, params object[] ops)
    {
        using var response = await client.PostAsJsonAsync("/api/sync/push", new { ops });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var results = body.GetProperty("results").EnumerateArray().ToArray();
        Assert.Equal(ops.Length, results.Length);
        return results;
    }

    private static Task<JsonElement> PullAsync(HttpClient client, long since, string entriesFrom = "2026-10-04", int? limit = null) =>
        Api.GetJsonAsync(client, $"/api/sync/pull?since={since}&entriesFrom={entriesFrom}" + (limit is { } l ? $"&limit={l}" : ""));

    private long Counter()
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        return db.SyncCounters.AsNoTracking().Single().Value;
    }

    private static string Status(JsonElement result) => result.GetProperty("status").GetString()!;

    private static JsonElement[] Items(JsonElement pull, string list) => pull.GetProperty(list).EnumerateArray().ToArray();

    private static JsonElement? Find(JsonElement pull, string list, string key, Guid id) =>
        Items(pull, list).Cast<JsonElement?>().SingleOrDefault(e => e!.Value.GetProperty(key).GetGuid() == id);

    // ---- out-of-order batch, order handling, idempotent replay -------------------------------

    [Fact]
    public async Task BatchWithEntryBeforeItsNewFoodAndManufacturerIsAppliedInDependencyOrder()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var manufacturerUid = Guid.NewGuid();
        var foodUid = Guid.NewGuid();
        var portionUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Buckwheat " + Api.Token();

        var food = FoodState(foodUid, name, f =>
        {
            f["manufacturerUid"] = manufacturerUid;
            f["portions"] = new[] { new { uid = portionUid, name = "bowl", grams = 180m } };
        });

        // The entry comes first, then its food, then the food's manufacturer.
        var results = await PushAsync(
            client,
            EntryOp(GramsEntry(entryId, foodUid, name, 180m), T0.AddMinutes(2)),
            FoodOp(food, T0.AddMinutes(1)),
            ManufacturerOp(manufacturerUid, "Mistral " + Api.Token(), T0));

        Assert.All(results, r => Assert.Equal("Applied", Status(r)));

        var pull = await PullAsync(client, since);
        var pulledFood = Find(pull, "foods", "uid", foodUid)!.Value;
        Assert.Equal(manufacturerUid, pulledFood.GetProperty("manufacturerUid").GetGuid());
        Assert.Equal(1, pulledFood.GetProperty("useCount").GetInt32());
        Assert.Equal(portionUid, Assert.Single(pulledFood.GetProperty("portions").EnumerateArray()).GetProperty("uid").GetGuid());
        Assert.NotNull(Find(pull, "manufacturers", "uid", manufacturerUid));

        var entry = Find(pull, "entries", "id", entryId)!.Value;
        Assert.Equal(foodUid, entry.GetProperty("foodUid").GetGuid());
        Assert.Equal(198.0m, entry.Dec("kcal"));
        Assert.Equal(7.6m, entry.Dec("protein"));
        Assert.Equal(2.0m, entry.Dec("fat"));
        Assert.Equal(38.3m, entry.Dec("carbs"));

        // The older endpoints see the same data.
        var day = await Api.GetJsonAsync(client, $"/api/days/{Today}");
        var dayEntry = Assert.Single(day.GetProperty("entries").EnumerateArray(), e => e.GetProperty("id").GetGuid() == entryId);
        Assert.Equal(foodUid, dayEntry.GetProperty("foodUid").GetGuid());
    }

    [Fact]
    public async Task ReplayingABatchReturnsTheSameResultsAndChangesNothing()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Oats " + Api.Token();
        object[] batch =
        [
            FoodOp(FoodState(foodUid, name), T0),
            EntryOp(GramsEntry(entryId, foodUid, name, 60m), T0.AddMinutes(1)),
        ];

        var first = await PushAsync(client, batch);
        var counter = Counter();
        var second = await PushAsync(client, batch);

        Assert.Equal(first.Select(r => r.GetRawText()), second.Select(r => r.GetRawText()));
        Assert.Equal(counter, Counter());

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal(1, (await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.Food!.Uid == foodUid)).UseCount);
        Assert.Equal(1, await db.Entries.CountAsync(e => e.Id == entryId));
    }

    [Fact]
    public async Task ReplayOfAnOlderOperationDoesNotUndoANewerChange()
    {
        using var client = factory.CreateClient();
        var uid = Guid.NewGuid();
        var token = Api.Token();
        var create = ManufacturerOp(uid, "Danone " + token, T0);
        var rename = ManufacturerOp(uid, "Danone Russia " + token, T0.AddMinutes(5));

        Assert.Equal("Applied", Status((await PushAsync(client, create))[0]));
        Assert.Equal("Applied", Status((await PushAsync(client, rename))[0]));
        Assert.Equal("Applied", Status((await PushAsync(client, create))[0]));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal("Danone Russia " + token, (await db.Manufacturers.AsNoTracking().SingleAsync(m => m.Uid == uid)).Name);
    }

    [Fact]
    public async Task SameOperationIdTwiceInOneBatchIsAppliedOnce()
    {
        using var client = factory.CreateClient();
        var entryId = Guid.NewGuid();
        var op = EntryOp(QuickEntry(entryId, 450m), T0);

        var results = await PushAsync(client, op, op);

        Assert.Equal(results[0].GetRawText(), results[1].GetRawText());
        Assert.Equal("Applied", Status(results[0]));
    }

    // ---- last change wins -----------------------------------------------------------------

    [Fact]
    public async Task OlderEditIsSupersededAndNewerEditWins()
    {
        using var client = factory.CreateClient();
        var uid = Guid.NewGuid();
        var name = "Yogurt " + Api.Token();
        await PushAsync(client, FoodOp(FoodState(uid, name), T0.AddMinutes(10)));

        var older = await PushAsync(client, FoodOp(FoodState(uid, name, f => f["kcal"] = 60m), T0.AddMinutes(5)));
        Assert.Equal("Superseded", Status(older[0]));

        var newer = await PushAsync(client, FoodOp(FoodState(uid, name, f => f["kcal"] = 70m), T0.AddMinutes(15)));
        Assert.Equal("Applied", Status(newer[0]));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var food = await db.Foods.AsNoTracking().SingleAsync(f => f.Uid == uid);
        Assert.Equal(70m, food.Kcal);
        Assert.Equal(T0.AddMinutes(15), DateTime.SpecifyKind(food.EditedAt, DateTimeKind.Utc));
    }

    [Fact]
    public async Task EqualEditTimesAreBrokenByArrivalSoTheLaterArrivalWins()
    {
        using var client = factory.CreateClient();
        var entryId = Guid.NewGuid();
        await PushAsync(client, EntryOp(QuickEntry(entryId, 300m), T0));

        var results = await PushAsync(client, EntryOp(QuickEntry(entryId, 350m), T0));

        Assert.Equal("Applied", Status(results[0]));
        var pull = await PullAsync(client, 0);
        Assert.Equal(350m, Find(pull, "entries", "id", entryId)!.Value.Dec("kcal"));
    }

    [Fact]
    public async Task OlderEntryEditIsSuperseded()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Rice " + Api.Token();
        await PushAsync(client, FoodOp(FoodState(foodUid, name), T0), EntryOp(GramsEntry(entryId, foodUid, name, 150m), T0.AddMinutes(30)));

        var results = await PushAsync(client, EntryOp(GramsEntry(entryId, foodUid, name, 200m), T0.AddMinutes(20)));

        Assert.Equal("Superseded", Status(results[0]));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal(150m, (await db.Entries.AsNoTracking().SingleAsync(e => e.Id == entryId)).Grams);
    }

    [Fact]
    public async Task EditTimeInTheFutureCountsAsNow()
    {
        using var client = factory.CreateClient();
        var uid = Guid.NewGuid();
        var before = DateTime.UtcNow;

        await PushAsync(client, ManufacturerOp(uid, "Valio " + Api.Token(), DateTime.UtcNow.AddDays(3)));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var editedAt = (await db.Manufacturers.AsNoTracking().SingleAsync(m => m.Uid == uid)).EditedAt;
        Assert.InRange(editedAt, before, DateTime.UtcNow);
    }

    // ---- delete wins ----------------------------------------------------------------------

    [Fact]
    public async Task NewerEditAfterADeleteIsDropped()
    {
        using var client = factory.CreateClient();
        var entryId = Guid.NewGuid();
        await PushAsync(client, EntryOp(QuickEntry(entryId, 500m), T0));
        await PushAsync(client, DeleteOp(entryId, T0.AddMinutes(1)));

        var results = await PushAsync(client, EntryOp(QuickEntry(entryId, 550m), T0.AddMinutes(10)));

        Assert.Equal("Deleted", Status(results[0]));
        var pull = await PullAsync(client, 0);
        Assert.Null(Find(pull, "entries", "id", entryId));
        Assert.NotNull(Find(pull, "deletedEntries", "id", entryId));
    }

    [Fact]
    public async Task OlderDeleteStillWinsOverANewerEdit()
    {
        using var client = factory.CreateClient();
        var entryId = Guid.NewGuid();
        await PushAsync(client, EntryOp(QuickEntry(entryId, 500m), T0), EntryOp(QuickEntry(entryId, 520m), T0.AddMinutes(30)));

        var results = await PushAsync(client, DeleteOp(entryId, T0.AddMinutes(5)));

        Assert.Equal("Applied", Status(results[0]));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.False(await db.Entries.AnyAsync(e => e.Id == entryId));
        Assert.NotNull((await db.Entries.IgnoreQueryFilters().AsNoTracking().SingleAsync(e => e.Id == entryId)).DeletedAt);
    }

    [Fact]
    public async Task DeleteThatArrivesBeforeTheCreateKeepsTheEntryDeleted()
    {
        using var client = factory.CreateClient();
        var entryId = Guid.NewGuid();

        var delete = await PushAsync(client, DeleteOp(entryId, T0.AddMinutes(5)));
        var create = await PushAsync(client, EntryOp(QuickEntry(entryId, 400m), T0));

        Assert.Equal("Applied", Status(delete[0]));
        Assert.Equal("Deleted", Status(create[0]));
        var day = await Api.GetJsonAsync(client, $"/api/days/{Today}");
        Assert.DoesNotContain(day.GetProperty("entries").EnumerateArray(), e => e.GetProperty("id").GetGuid() == entryId);
    }

    // ---- pull: tombstones, window, paging -------------------------------------------------

    [Fact]
    public async Task PullListsTombstonesFromPushAndFromTheOlderDeleteEndpoint()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var pushed = Guid.NewGuid();
        var viaEndpoint = Guid.NewGuid();
        await PushAsync(client, EntryOp(QuickEntry(pushed, 200m), T0), EntryOp(QuickEntry(viaEndpoint, 250m), T0));

        await PushAsync(client, DeleteOp(pushed, T0.AddMinutes(1)));
        using (var response = await client.DeleteAsync(new Uri($"/api/entries/{viaEndpoint}", UriKind.Relative)))
        {
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
        }

        var pull = await PullAsync(client, since);
        Assert.Null(Find(pull, "entries", "id", pushed));
        Assert.Null(Find(pull, "entries", "id", viaEndpoint));
        var tombstone = Find(pull, "deletedEntries", "id", pushed)!.Value;
        Assert.Equal(JsonValueKind.String, tombstone.GetProperty("deletedAt").ValueKind);
        Assert.EndsWith("Z", tombstone.GetProperty("deletedAt").GetString(), StringComparison.Ordinal);
        Assert.NotNull(Find(pull, "deletedEntries", "id", viaEndpoint));

        // A deleted entry can't come back through the older create endpoint either.
        using var again = await client.PostAsJsonAsync("/api/entries", new
        {
            id = viaEndpoint, date = Today, foodId = (int?)null, newFood = (object?)null,
            grams = (decimal?)null, portionFraction = (decimal?)null, quick = new { kcal = 250m, protein = (decimal?)null, fat = (decimal?)null, carbs = (decimal?)null, note = (string?)null },
        });
        Assert.Equal(HttpStatusCode.Conflict, again.StatusCode);
    }

    [Fact]
    public async Task EntriesBeforeTheWindowAreListedOnlyByIdAndRecentOnesInFull()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var recent = Guid.NewGuid();
        var old = Guid.NewGuid();
        await PushAsync(client, EntryOp(QuickEntry(recent, 300m, "2026-10-20"), T0), EntryOp(QuickEntry(old, 300m, "2026-09-01"), T0));

        var pull = await PullAsync(client, since, entriesFrom: "2026-10-04");

        Assert.NotNull(Find(pull, "entries", "id", recent));
        Assert.Null(Find(pull, "entries", "id", old));
        Assert.Contains(Items(pull, "entriesOutsideWindow"), e => e.GetGuid() == old);
    }

    [Fact]
    public async Task CursorPagesThroughChangesInOrderWithoutGapsOrRepeats()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var token = Api.Token();
        var uids = Enumerable.Range(1, 5).Select(_ => Guid.NewGuid()).ToList();
        await PushAsync(client, uids.Select((uid, i) => (object)ManufacturerOp(uid, $"Maker {i} {token}", T0)).ToArray());

        var seen = new List<Guid>();
        var cursor = since;
        var pages = 0;
        bool hasMore;
        do
        {
            var page = await PullAsync(client, cursor, limit: 2);
            var items = Items(page, "manufacturers");
            Assert.True(items.Length <= 2);
            seen.AddRange(items.Select(m => m.GetProperty("uid").GetGuid()));
            var next = page.GetProperty("cursor").GetInt64();
            Assert.True(next > cursor);
            cursor = next;
            hasMore = page.GetProperty("hasMore").GetBoolean();
            pages++;
        }
        while (hasMore);

        Assert.Equal(3, pages);
        Assert.Equal(uids, seen);

        var empty = await PullAsync(client, cursor);
        Assert.Empty(Items(empty, "manufacturers"));
        Assert.False(empty.GetProperty("hasMore").GetBoolean());
        Assert.Equal(cursor, empty.GetProperty("cursor").GetInt64());
    }

    [Fact]
    public async Task ChangedPortionsBringTheirFoodBackIntoThePull()
    {
        using var client = factory.CreateClient();
        var food = await Api.CreateFoodAsync(client, "Bread " + Api.Token());
        var since = Counter();

        var body = Api.FoodBody(food.GetProperty("name").GetString()!, f => f["portions"] = new[] { new { id = (int?)null, name = "slice", grams = 30m } });
        using var response = await client.PutAsJsonAsync($"/api/foods/{food.Id()}", body);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);

        var pull = await PullAsync(client, since);
        var pulled = Assert.Single(Items(pull, "foods"));
        var portion = Assert.Single(pulled.GetProperty("portions").EnumerateArray());
        Assert.Equal("slice", portion.GetProperty("name").GetString());
        Assert.NotEqual(Guid.Empty, portion.GetProperty("uid").GetGuid());
    }

    [Fact]
    public async Task CursorAheadOfTheServerAsksForAReset()
    {
        using var client = factory.CreateClient();

        var pull = await PullAsync(client, Counter() + 1000);

        Assert.True(pull.GetProperty("reset").GetBoolean());
        Assert.True(pull.GetProperty("cursor").GetInt64() <= Counter());
    }

    [Fact]
    public async Task PullWithoutWindowStartIsAValidationError()
    {
        using var client = factory.CreateClient();
        using var response = await client.GetAsync(new Uri("/api/sync/pull?since=0", UriKind.Relative));
        Assert.Contains("entriesFrom", await Api.ErrorKeysAsync(response));
    }

    // ---- validation, merge ----------------------------------------------------------------

    [Fact]
    public async Task InvalidOperationsAreRejectedWithFieldErrorsAndTheRestOfTheBatchIsApplied()
    {
        using var client = factory.CreateClient();
        var good = Guid.NewGuid();
        var badFood = Guid.NewGuid();
        var name = "Cheese " + Api.Token();

        var results = await PushAsync(
            client,
            FoodOp(FoodState(badFood, name, f => f["kcal"] = 2000m), T0),
            EntryOp(GramsEntry(Guid.NewGuid(), Guid.NewGuid(), "Unknown", 100m), T0),
            EntryOp(GramsEntry(Guid.NewGuid(), Guid.NewGuid(), "Zero", 0m), T0),
            EntryOp(QuickEntry(good, 320m), T0));

        Assert.Equal(["Rejected", "Rejected", "Rejected", "Applied"], results.Select(Status));
        Assert.True(results[0].GetProperty("errors").TryGetProperty("food.kcal", out _));
        Assert.True(results[1].GetProperty("errors").TryGetProperty("entry.foodUid", out _));
        Assert.True(results[2].GetProperty("errors").TryGetProperty("entry.grams", out _));
        Assert.Equal(JsonValueKind.Null, results[3].GetProperty("errors").ValueKind);
    }

    [Fact]
    public async Task RejectedOperationIsCheckedAgainOnReplay()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var name = "Kefir " + Api.Token();
        var entry = EntryOp(GramsEntry(Guid.NewGuid(), foodUid, name, 250m), T0.AddMinutes(1));

        Assert.Equal("Rejected", Status((await PushAsync(client, entry))[0]));
        await PushAsync(client, FoodOp(FoodState(foodUid, name), T0));

        Assert.Equal("Applied", Status((await PushAsync(client, entry))[0]));
    }

    [Fact]
    public async Task NewEntryForAnArchivedFoodIsRejected()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var name = "Old soup " + Api.Token();
        await PushAsync(client, FoodOp(FoodState(foodUid, name, f => f["isArchived"] = true), T0));

        var results = await PushAsync(client, EntryOp(GramsEntry(Guid.NewGuid(), foodUid, name, 300m), T0.AddMinutes(1)));

        Assert.Equal("Rejected", Status(results[0]));
        Assert.True(results[0].GetProperty("errors").TryGetProperty("entry.foodUid", out _));
    }

    [Fact]
    public async Task NewManufacturerWithAnExistingNameIsMergedIntoIt()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var existing = Guid.NewGuid();
        var duplicate = Guid.NewGuid();
        var foodUid = Guid.NewGuid();
        await PushAsync(client, ManufacturerOp(existing, "Grow Food " + token, T0));

        var results = await PushAsync(
            client,
            ManufacturerOp(duplicate, "grow food " + token, T0.AddMinutes(1)),
            FoodOp(FoodState(foodUid, "Teriyaki bowl " + token, f => f["manufacturerUid"] = duplicate), T0.AddMinutes(2)));

        Assert.Equal("Merged", Status(results[0]));
        Assert.Equal(existing, results[0].GetProperty("mergedInto").GetGuid());
        Assert.Equal("Applied", Status(results[1]));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var food = await db.Foods.AsNoTracking().Include(f => f.Manufacturer).SingleAsync(f => f.Uid == foodUid);
        Assert.Equal(existing, food.Manufacturer!.Uid);
        Assert.False(await db.Manufacturers.AnyAsync(m => m.Uid == duplicate));
    }

    [Fact]
    public async Task PortionOnlyEntryTotalsAreTheOnePortionValuesTimesTheFraction()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Teriyaki bowl " + Api.Token();
        var food = FoodState(foodUid, name, f =>
        {
            f["basis"] = "PerPortion";
            f["kcal"] = 400m;
            f["protein"] = 24m;
            f["fat"] = 10m;
            f["carbs"] = 52m;
        });
        var entry = GramsEntry(entryId, foodUid, name, 0m);
        entry["grams"] = null;
        entry["portionFraction"] = 0.5m;
        entry["kcalPer100g"] = entry["proteinPer100g"] = entry["fatPer100g"] = entry["carbsPer100g"] = null;
        entry["kcalPerPortion"] = 400m;
        entry["proteinPerPortion"] = 24m;
        entry["fatPerPortion"] = 10m;
        entry["carbsPerPortion"] = 52m;

        var results = await PushAsync(client, FoodOp(food, T0), EntryOp(entry, T0));

        Assert.All(results, r => Assert.Equal("Applied", Status(r)));
        var pulled = Find(await PullAsync(client, 0), "entries", "id", entryId)!.Value;
        Assert.Equal(JsonValueKind.Null, pulled.GetProperty("grams").ValueKind);
        Assert.Equal(0.5m, pulled.Dec("portionFraction"));
        Assert.Equal(200m, pulled.Dec("kcal"));
        Assert.Equal(12m, pulled.Dec("protein"));
        Assert.Equal(5m, pulled.Dec("fat"));
        Assert.Equal(26m, pulled.Dec("carbs"));
    }

    [Fact]
    public async Task ArchiveAfterAnEntryInTheSameBatchAppliesAfterIt()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var manufacturerUid = Guid.NewGuid();
        var foodUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Curd " + token;
        var food = FoodState(foodUid, name, f => f["manufacturerUid"] = manufacturerUid);

        // Made offline in this order: manufacturer, food, entry, then both archived.
        var results = await PushAsync(
            client,
            ManufacturerOp(manufacturerUid, "Prostokvashino " + token, T0),
            FoodOp(food, T0.AddMinutes(1)),
            EntryOp(GramsEntry(entryId, foodUid, name, 200m), T0.AddMinutes(2)),
            FoodOp(FoodState(foodUid, name, f =>
            {
                f["manufacturerUid"] = manufacturerUid;
                f["isArchived"] = true;
            }), T0.AddMinutes(3)),
            ManufacturerOp(manufacturerUid, "Prostokvashino " + token, T0.AddMinutes(4), isArchived: true));

        Assert.All(results, r => Assert.Equal("Applied", Status(r)));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.True((await db.Foods.AsNoTracking().SingleAsync(f => f.Uid == foodUid)).IsArchived);
        Assert.True((await db.Manufacturers.AsNoTracking().SingleAsync(m => m.Uid == manufacturerUid)).IsArchived);
        Assert.Equal(200m, (await db.Entries.AsNoTracking().SingleAsync(e => e.Id == entryId)).Grams);
    }

    [Fact]
    public async Task ReplayedMergeStillMapsTheDeviceUidForTheRestOfTheBatch()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var existing = Guid.NewGuid();
        var duplicate = Guid.NewGuid();
        var foodUid = Guid.NewGuid();
        await PushAsync(client, ManufacturerOp(existing, "Vkusvill " + token, T0));
        var merge = ManufacturerOp(duplicate, "VkusVill " + token, T0.AddMinutes(1));
        var name = "Syrniki " + token;

        var first = await PushAsync(
            client,
            merge,
            FoodOp(FoodState(foodUid, name, f =>
            {
                f["manufacturerUid"] = duplicate;
                f["kcal"] = 2000m;
            }), T0.AddMinutes(2)));
        Assert.Equal(["Merged", "Rejected"], first.Select(Status));

        // The device fixes the food and sends its outbox again, with the merge it never saw an answer to.
        var second = await PushAsync(
            client,
            merge,
            FoodOp(FoodState(foodUid, name, f => f["manufacturerUid"] = duplicate), T0.AddMinutes(3)));

        Assert.Equal(["Merged", "Applied"], second.Select(Status));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var food = await db.Foods.AsNoTracking().Include(f => f.Manufacturer).SingleAsync(f => f.Uid == foodUid);
        Assert.Equal(existing, food.Manufacturer!.Uid);
    }

    [Fact]
    public async Task EditTimeWithoutATimeZoneIsRejected()
    {
        using var client = factory.CreateClient();
        var op = EntryOp(QuickEntry(Guid.NewGuid(), 300m), T0);
        op["editedAt"] = "2026-11-02T08:00:00";
        var otherCase = EntryOp(QuickEntry(Guid.NewGuid(), 300m), T0);
        otherCase.Remove("editedAt");
        otherCase["EditedAt"] = "2026-11-02T08:00:00";

        var results = await PushAsync(client, op, otherCase);

        Assert.All(results, r =>
        {
            Assert.Equal("Rejected", Status(r));
            Assert.True(r.GetProperty("errors").TryGetProperty("editedAt", out _));
        });
    }

    [Fact]
    public async Task LaterChangesOfAMergedManufacturerGoToTheOneItWasMergedInto()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var existing = Guid.NewGuid();
        var duplicate = Guid.NewGuid();
        await PushAsync(client, ManufacturerOp(existing, "Azbuka " + token, T0));
        var merge = ManufacturerOp(duplicate, "azbuka " + token, T0.AddMinutes(1));

        // Made offline: the producer was created (it already existed on the server), renamed, then archived.
        var first = await PushAsync(
            client,
            merge,
            ManufacturerOp(duplicate, "Azbuka Vkusa " + token, T0.AddMinutes(2)),
            ManufacturerOp(duplicate, "Azbuka Vkusa " + token, T0.AddMinutes(3), isArchived: true));

        Assert.Equal(["Merged", "Applied", "Applied"], first.Select(Status));
        Assert.All(first, r => Assert.Equal(existing, r.GetProperty("mergedInto").GetGuid()));

        // The same merge sent again with a newer change still reaches the existing producer.
        var second = await PushAsync(client, merge, ManufacturerOp(duplicate, "Azbuka Vkusa " + token, T0.AddMinutes(4)));
        Assert.Equal(["Merged", "Applied"], second.Select(Status));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var manufacturer = await db.Manufacturers.AsNoTracking().SingleAsync(m => m.Uid == existing);
        Assert.Equal("Azbuka Vkusa " + token, manufacturer.Name);
        Assert.False(manufacturer.IsArchived);
        Assert.False(await db.Manufacturers.AnyAsync(m => m.Uid == duplicate));
    }

    [Fact]
    public async Task ValuesTooLargeToComputeAreRejectedWithoutStoppingTheBatch()
    {
        // The only values here that are not everyday ones: they guard the overflow path.
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var good = Guid.NewGuid();
        var name = "Huge " + Api.Token();
        var macros = GramsEntry(Guid.NewGuid(), foodUid, name, 100m);
        macros["proteinPer100g"] = 50_000_000_000_000_000_000_000_000_000m;
        macros["fatPer100g"] = 50_000_000_000_000_000_000_000_000_000m;
        var portion = GramsEntry(Guid.NewGuid(), foodUid, name, 0m);
        portion["grams"] = null;
        portion["portionFraction"] = 10m;
        portion["kcalPer100g"] = portion["proteinPer100g"] = portion["fatPer100g"] = portion["carbsPer100g"] = null;
        portion["kcalPerPortion"] = 70_000_000_000_000_000_000_000_000_000m;
        portion["proteinPerPortion"] = portion["fatPerPortion"] = portion["carbsPerPortion"] = 1m;

        var results = await PushAsync(
            client,
            FoodOp(FoodState(foodUid, name), T0),
            EntryOp(macros, T0),
            EntryOp(portion, T0),
            EntryOp(QuickEntry(good, 310m), T0));

        Assert.Equal(["Applied", "Rejected", "Rejected", "Applied"], results.Select(Status));
        Assert.True(results[1].GetProperty("errors").TryGetProperty("entry.proteinPer100g", out _));
        Assert.True(results[2].GetProperty("errors").TryGetProperty("entry.kcalPerPortion", out _));
    }

    [Fact]
    public async Task EntryKindCannotChange()
    {
        using var client = factory.CreateClient();
        var foodUid = Guid.NewGuid();
        var entryId = Guid.NewGuid();
        var name = "Pasta " + Api.Token();
        await PushAsync(client, FoodOp(FoodState(foodUid, name), T0), EntryOp(GramsEntry(entryId, foodUid, name, 120m), T0));

        var results = await PushAsync(client, EntryOp(QuickEntry(entryId, 400m), T0.AddMinutes(1)));

        Assert.Equal("Rejected", Status(results[0]));
        Assert.True(results[0].GetProperty("errors").TryGetProperty("entry.kind", out _));
    }

    [Fact]
    public async Task OperationThatCannotBeReadIsRejectedAlone()
    {
        using var client = factory.CreateClient();
        var good = Guid.NewGuid();
        var unreadable = Op("UpsertEntry", T0);
        unreadable["entry"] = new { id = Guid.NewGuid(), date = "02.11.2026" };

        var results = await PushAsync(client, unreadable, EntryOp(QuickEntry(good, 280m), T0));

        Assert.Equal("Rejected", Status(results[0]));
        Assert.True(results[0].GetProperty("errors").TryGetProperty("entry.date", out _));
        Assert.Equal("Applied", Status(results[1]));
    }

    // ---- older endpoints feed the pull ----------------------------------------------------

    [Fact]
    public async Task FoodsAndEntriesFromTheOlderEndpointsAppearInThePull()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var food = await Api.CreateFoodAsync(client, "Apple " + Api.Token());
        var entry = await Api.LogGramsAsync(client, food.Id(), 150m, Today);

        var pull = await PullAsync(client, since);

        var pulledFood = Assert.Single(Items(pull, "foods"));
        Assert.NotEqual(Guid.Empty, pulledFood.GetProperty("uid").GetGuid());
        Assert.Equal(1, pulledFood.GetProperty("useCount").GetInt32());
        var pulledEntry = Assert.Single(Items(pull, "entries"));
        Assert.Equal(entry.GetProperty("id").GetGuid(), pulledEntry.GetProperty("id").GetGuid());
        Assert.Equal(pulledFood.GetProperty("uid").GetGuid(), pulledEntry.GetProperty("foodUid").GetGuid());
    }

    // ---- barcodes -------------------------------------------------------------------------

    private static string? BarcodeOf(JsonElement pull, Guid foodUid) =>
        Find(pull, "foods", "uid", foodUid)!.Value.GetProperty("barcode").GetString();

    [Fact]
    public async Task PushedFoodWithABarcodeReachesThePull()
    {
        using var client = factory.CreateClient();
        var since = Counter();
        var uid = Guid.NewGuid();
        var code = Api.NewEan13();

        var results = await PushAsync(client, FoodOp(FoodState(uid, "Kefir " + Api.Token(), f =>
        {
            f["barcode"] = code;
            f["source"] = "OpenFoodFacts";
        }), T0));

        Assert.Equal("Applied", Status(results[0]));
        var pull = await PullAsync(client, since);
        Assert.Equal(code, BarcodeOf(pull, uid));
        Assert.Equal("OpenFoodFacts", Find(pull, "foods", "uid", uid)!.Value.GetProperty("source").GetString());
    }

    [Fact]
    public async Task SecondFoodWithTheSameCodeInABatchIsRejectedAndTheRestApplies()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var firstName = "Yogurt " + Api.Token();

        var results = await PushAsync(
            client,
            FoodOp(FoodState(Guid.NewGuid(), firstName, f => f["barcode"] = code), T0),
            FoodOp(FoodState(Guid.NewGuid(), "Yogurt copy " + Api.Token(), f => f["barcode"] = code), T0.AddMinutes(1)),
            EntryOp(QuickEntry(Guid.NewGuid(), 210m), T0.AddMinutes(2)));

        Assert.Equal(["Applied", "Rejected", "Applied"], results.Select(Status));
        Assert.Equal(
            [$"{firstName} already has this barcode"],
            results[1].GetProperty("errors").GetProperty("food.barcode").EnumerateArray().Select(e => e.GetString()));
    }

    [Fact]
    public async Task ClearingOnOneFoodThenSettingOnAnotherInOneBatchApplies()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        var nameA = "Old cottage cheese " + Api.Token();
        await PushAsync(client, FoodOp(FoodState(a, nameA, f => f["barcode"] = code), T0));
        var since = Counter();

        var results = await PushAsync(
            client,
            FoodOp(FoodState(a, nameA, f => f["barcode"] = null), T0.AddMinutes(1)),
            FoodOp(FoodState(b, "Cottage cheese 5% " + Api.Token(), f => f["barcode"] = code), T0.AddMinutes(2)));

        Assert.Equal(["Applied", "Applied"], results.Select(Status));
        var pull = await PullAsync(client, since);
        Assert.Null(BarcodeOf(pull, a));
        Assert.Equal(code, BarcodeOf(pull, b));
    }

    [Fact]
    public async Task UnarchivingAFoodWhoseBarcodeIsTakenIsRejectedAndTheRestApplies()
    {
        using var client = factory.CreateClient();
        var code = Api.NewEan13();
        var old = Guid.NewGuid();
        var oldName = "Muesli " + Api.Token();
        var takenName = "Muesli new recipe " + Api.Token();
        await PushAsync(
            client,
            FoodOp(FoodState(old, oldName, f => { f["barcode"] = code; f["isArchived"] = true; }), T0),
            FoodOp(FoodState(Guid.NewGuid(), takenName, f => f["barcode"] = code), T0.AddMinutes(1)));

        var results = await PushAsync(
            client,
            FoodOp(FoodState(old, oldName, f => { f["barcode"] = code; f["isArchived"] = false; }), T0.AddMinutes(2)),
            EntryOp(QuickEntry(Guid.NewGuid(), 380m), T0.AddMinutes(3)));

        Assert.Equal(["Rejected", "Applied"], results.Select(Status));
        Assert.Equal(
            [$"{takenName} already has this barcode"],
            results[0].GetProperty("errors").GetProperty("food.barcode").EnumerateArray().Select(e => e.GetString()));

        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.True((await db.Foods.AsNoTracking().SingleAsync(f => f.Uid == old)).IsArchived);
    }

    [Fact]
    public async Task OlderBarcodeChangeIsSuperseded()
    {
        using var client = factory.CreateClient();
        var uid = Guid.NewGuid();
        var name = "Rye bread " + Api.Token();
        var newer = Api.NewEan13();

        await PushAsync(client, FoodOp(FoodState(uid, name, f => f["barcode"] = newer), T0.AddMinutes(5)));
        var results = await PushAsync(client, FoodOp(FoodState(uid, name, f => f["barcode"] = Api.NewEan13()), T0));

        Assert.Equal("Superseded", Status(results[0]));
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Equal(newer, (await db.Foods.AsNoTracking().SingleAsync(f => f.Uid == uid)).Barcode);
    }

    [Fact]
    public async Task InvalidBarcodeIsRejectedOnFoodBarcode()
    {
        using var client = factory.CreateClient();

        var results = await PushAsync(client, FoodOp(FoodState(Guid.NewGuid(), "Tea " + Api.Token(), f => f["barcode"] = "4600605012346"), T0));

        Assert.Equal("Rejected", Status(results[0]));
        Assert.True(results[0].GetProperty("errors").TryGetProperty("food.barcode", out _));
    }
}
