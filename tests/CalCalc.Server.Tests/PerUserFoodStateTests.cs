using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

/// <summary>
/// Favourites and the usage counters (use count, last use, search order) belong to the signed-in
/// user; foods, manufacturers and portions stay one shared catalogue. Real logins, real SQLite.
/// </summary>
public sealed class PerUserFoodStateTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{

    private async Task<HttpClient> MemberAsync()
    {
        using var admin = factory.CreateClient();
        var username = Api.Token();
        using var create = await admin.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        return await factory.LoginAsync(username, "member-password-123!");
    }

    private static Task<JsonElement> PullAsync(HttpClient client, long since = 0) =>
        Api.GetJsonAsync(client, $"/api/sync/pull?since={since}&entriesFrom=2026-01-01");

    private static JsonElement? SyncFood(JsonElement pull, string name) =>
        pull.GetProperty("foods").EnumerateArray().Where(f => f.GetProperty("name").GetString() == name).Select(f => (JsonElement?)f).SingleOrDefault();

    private static async Task<Guid> UidAsync(HttpClient client, string name) =>
        SyncFood(await PullAsync(client), name)!.Value.GetProperty("uid").GetGuid();

    private static async Task<List<string>> SearchNamesAsync(HttpClient client, string word) =>
        (await Api.GetJsonAsync(client, $"/api/foods?q={word}")).EnumerateArray().Select(f => f.GetProperty("name").GetString()!).ToList();

    private static async Task<bool> IsFavouriteAsync(HttpClient client, int id) =>
        (await Api.GetJsonAsync(client, $"/api/foods/{id}")).GetProperty("isFavorite").GetBoolean();

    private static async Task SetFavouriteAsync(HttpClient client, int id, bool favourite)
    {
        using var response = favourite
            ? await client.PostAsync(new Uri($"/api/foods/{id}/favorite", UriKind.Relative), null)
            : await client.DeleteAsync(new Uri($"/api/foods/{id}/favorite", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
    }

    private static async Task<JsonElement> PushAsync(HttpClient client, params object[] ops)
    {
        using var response = await client.PostAsJsonAsync("/api/sync/push", new { ops });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("results");
    }

    private static object SetFavouriteOp(Guid opId, Guid foodUid, bool favourite, string editedAt) =>
        new { opId, type = "SetFavorite", editedAt, favorite = new { foodUid, isFavorite = favourite } };

    private static object EntryOp(Guid opId, Guid foodUid, string editedAt) => new
    {
        opId,
        type = "UpsertEntry",
        editedAt,
        entry = new
        {
            id = Guid.NewGuid(),
            date = "2026-11-01",
            kind = "Food",
            foodUid,
            foodName = "x",
            grams = 150m,
            kcalPer100g = 110m,
            proteinPer100g = 4.2m,
            fatPer100g = 1.1m,
            carbsPer100g = 21.3m,
        },
    };

    [Fact]
    public async Task OneUsersFavouriteToggleNeverChangesAnotherUsersFavourite()
    {
        var word = Api.Token();
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var food = await Api.CreateFoodAsync(owner, $"{word} творог 5%");
        var id = food.Id();

        await SetFavouriteAsync(owner, id, true);
        Assert.True(await IsFavouriteAsync(owner, id));
        Assert.False(await IsFavouriteAsync(member, id));
        Assert.False((await Api.GetJsonAsync(member, $"/api/foods?q={word}")).EnumerateArray().Single().GetProperty("isFavorite").GetBoolean());

        await SetFavouriteAsync(member, id, true);
        await SetFavouriteAsync(owner, id, false);
        Assert.False(await IsFavouriteAsync(owner, id));
        Assert.True(await IsFavouriteAsync(member, id));
    }

    [Fact]
    public async Task SearchOrderFollowsTheCallersOwnFavouritesAndUsage()
    {
        var word = Api.Token();
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var buckwheat = await Api.CreateFoodAsync(owner, $"{word} гречка варёная");
        var rice = await Api.CreateFoodAsync(owner, $"{word} рис отварной");
        var oats = await Api.CreateFoodAsync(owner, $"{word} овсянка на воде");

        // Owner: favourite rice, eats buckwheat twice. Member: favourite buckwheat, eats oats three times.
        await SetFavouriteAsync(owner, rice.Id(), true);
        await Api.LogGramsAsync(owner, buckwheat.Id(), 200);
        await Api.LogGramsAsync(owner, buckwheat.Id(), 180);
        await SetFavouriteAsync(member, buckwheat.Id(), true);
        for (var i = 0; i < 3; i++)
        {
            await Api.LogGramsAsync(member, oats.Id(), 250);
        }

        Assert.Equal([$"{word} рис отварной", $"{word} гречка варёная", $"{word} овсянка на воде"], await SearchNamesAsync(owner, word));
        Assert.Equal([$"{word} гречка варёная", $"{word} овсянка на воде", $"{word} рис отварной"], await SearchNamesAsync(member, word));
    }

    [Fact]
    public async Task UsageCountersAndLastUsedAreKeptPerUserAndReachOnlyThatUsersPull()
    {
        var word = Api.Token();
        var name = $"{word} кефир 1%";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var kefir = await Api.CreateFoodAsync(owner, name);

        await Api.LogGramsAsync(owner, kefir.Id(), 250);
        await Api.LogGramsAsync(owner, kefir.Id(), 200);

        var ownerFood = SyncFood(await PullAsync(owner), name)!.Value;
        Assert.Equal(2, ownerFood.GetProperty("useCount").GetInt32());
        Assert.NotEqual(JsonValueKind.Null, ownerFood.GetProperty("lastUsedAt").ValueKind);
        var memberFood = SyncFood(await PullAsync(member), name)!.Value;
        Assert.Equal(0, memberFood.GetProperty("useCount").GetInt32());
        Assert.Equal(JsonValueKind.Null, memberFood.GetProperty("lastUsedAt").ValueKind);

        await Api.LogGramsAsync(member, kefir.Id(), 300);
        Assert.Equal(1, SyncFood(await PullAsync(member), name)!.Value.GetProperty("useCount").GetInt32());
        Assert.Equal(2, SyncFood(await PullAsync(owner), name)!.Value.GetProperty("useCount").GetInt32());
    }

    [Fact]
    public async Task ANewFoodLoggedWithFavouriteIsFavouriteAndUsedOnlyForTheLogger()
    {
        var word = Api.Token();
        var name = $"{word} сырники";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        using var response = await member.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2026-11-01",
            newFood = Api.FoodBody(name, b => b["isFavorite"] = true),
            grams = 120m,
        });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);

        var mine = SyncFood(await PullAsync(member), name)!.Value;
        Assert.True(mine.GetProperty("isFavorite").GetBoolean());
        Assert.Equal(1, mine.GetProperty("useCount").GetInt32());
        var theirs = SyncFood(await PullAsync(owner), name)!.Value;
        Assert.False(theirs.GetProperty("isFavorite").GetBoolean());
        Assert.Equal(0, theirs.GetProperty("useCount").GetInt32());
    }

    [Fact]
    public async Task EditingAFoodWithAFavouriteFlagOnlyTouchesTheEditorsFavourite()
    {
        var word = Api.Token();
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var food = await Api.CreateFoodAsync(owner, $"{word} суп", b => b["isFavorite"] = true);
        var id = food.Id();
        Assert.True(await IsFavouriteAsync(owner, id));
        Assert.False(await IsFavouriteAsync(member, id));

        using var edit = await member.PutAsJsonAsync($"/api/foods/{id}", Api.FoodBody($"{word} суп", b => b["isFavorite"] = false));
        Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
        Assert.True(await IsFavouriteAsync(owner, id));

        using var editToFavourite = await member.PutAsJsonAsync($"/api/foods/{id}", Api.FoodBody($"{word} суп", b => b["isFavorite"] = true));
        Assert.Equal(HttpStatusCode.OK, editToFavourite.StatusCode);
        Assert.True(await IsFavouriteAsync(member, id));
        using var ownerEdit = await owner.PutAsJsonAsync($"/api/foods/{id}", Api.FoodBody($"{word} суп", b => b["isFavorite"] = false));
        Assert.Equal(HttpStatusCode.OK, ownerEdit.StatusCode);
        Assert.False(await IsFavouriteAsync(owner, id));
        Assert.True(await IsFavouriteAsync(member, id));
    }

    [Fact]
    public async Task SyncedFavouriteIsPrivateAndTheChangeReachesTheUsersNextPullEvenWhenTheFoodDidNotChange()
    {
        var word = Api.Token();
        var name = $"{word} гречка";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        await Api.CreateFoodAsync(owner, name);
        var uid = await UidAsync(member, name);
        var memberCursor = (await PullAsync(member)).GetProperty("cursor").GetInt64();
        var ownerCursor = (await PullAsync(owner)).GetProperty("cursor").GetInt64();

        var results = await PushAsync(member, SetFavouriteOp(Guid.NewGuid(), uid, true, "2026-11-01T12:00:00Z"));
        Assert.Equal("Applied", results[0].GetProperty("status").GetString());

        var memberPull = await PullAsync(member, memberCursor);
        Assert.True(SyncFood(memberPull, name)!.Value.GetProperty("isFavorite").GetBoolean());
        var ownerPull = await PullAsync(owner, ownerCursor);
        Assert.Null(SyncFood(ownerPull, name));
        Assert.False(SyncFood(await PullAsync(owner), name)!.Value.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task SyncedFavouriteLastChangeWinsPerUserAndReplayIsStable()
    {
        var word = Api.Token();
        var name = $"{word} рис";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        await Api.CreateFoodAsync(owner, name);
        var uid = await UidAsync(member, name);
        var newer = SetFavouriteOp(Guid.NewGuid(), uid, true, "2026-11-01T12:00:00Z");
        var older = SetFavouriteOp(Guid.NewGuid(), uid, false, "2026-11-01T11:00:00Z");

        Assert.Equal("Applied", (await PushAsync(member, newer))[0].GetProperty("status").GetString());
        Assert.Equal("Superseded", (await PushAsync(member, older))[0].GetProperty("status").GetString());
        Assert.Equal("Applied", (await PushAsync(member, newer))[0].GetProperty("status").GetString());
        Assert.True(SyncFood(await PullAsync(member), name)!.Value.GetProperty("isFavorite").GetBoolean());

        // The owner's older time does not lose to the member's newer one: they are different users.
        Assert.Equal("Applied", (await PushAsync(owner, SetFavouriteOp(Guid.NewGuid(), uid, true, "2026-11-01T10:00:00Z")))[0].GetProperty("status").GetString());
        Assert.Equal("Applied", (await PushAsync(owner, SetFavouriteOp(Guid.NewGuid(), uid, false, "2026-11-01T10:30:00Z")))[0].GetProperty("status").GetString());
        Assert.False(SyncFood(await PullAsync(owner), name)!.Value.GetProperty("isFavorite").GetBoolean());
        Assert.True(SyncFood(await PullAsync(member), name)!.Value.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task SyncedFavouriteOfAnUnknownFoodIsRejected()
    {
        using var member = await MemberAsync();
        var results = await PushAsync(member, SetFavouriteOp(Guid.NewGuid(), Guid.NewGuid(), true, "2026-11-01T12:00:00Z"));
        Assert.Equal("Rejected", results[0].GetProperty("status").GetString());
        Assert.True(results[0].GetProperty("errors").TryGetProperty("favorite.foodUid", out _));
    }

    [Fact]
    public async Task AFoodChangeQueuedByTheOlderAppStillCarriesTheUsersOwnFlagAndNeverTheOthers()
    {
        var uid = Guid.NewGuid();
        var name = $"{Api.Token()} сырники";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        object Upsert(Guid opId, bool favourite, string editedAt) => new
        {
            opId,
            type = "UpsertFood",
            editedAt,
            food = new { uid, name, basis = "Per100g", kcal = 220m, protein = 14m, fat = 12m, carbs = 12m, isFavorite = favourite, isArchived = false, source = "Manual", portions = Array.Empty<object>() },
        };

        // The older app saved the flag inside the food and left it in its outbox over the upgrade.
        var created = await PushAsync(member, Upsert(Guid.NewGuid(), true, "2026-11-01T12:00:00Z"));
        Assert.Equal("Applied", created[0].GetProperty("status").GetString());
        Assert.True(SyncFood(await PullAsync(member), name)!.Value.GetProperty("isFavorite").GetBoolean());
        Assert.False(SyncFood(await PullAsync(owner), name)!.Value.GetProperty("isFavorite").GetBoolean());

        var cleared = await PushAsync(member, Upsert(Guid.NewGuid(), false, "2026-11-01T13:00:00Z"));
        Assert.Equal("Applied", cleared[0].GetProperty("status").GetString());
        Assert.False(SyncFood(await PullAsync(member), name)!.Value.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task ALegacyFlagSurvivesWhenAnotherUsersNewerCatalogueEditSupersedesTheFoodChange()
    {
        var uid = Guid.NewGuid();
        var name = $"{Api.Token()} запеканка";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        object Upsert(Guid opId, string foodName, bool? favourite, string editedAt) => new
        {
            opId,
            type = "UpsertFood",
            editedAt,
            food = new { uid, name = foodName, basis = "Per100g", kcal = 220m, protein = 14m, fat = 12m, carbs = 12m, isFavorite = favourite, isArchived = false, source = "Manual", portions = Array.Empty<object>() },
        };

        await PushAsync(owner, Upsert(Guid.NewGuid(), name, null, "2026-11-01T12:00:00Z"));
        // The owner renamed the shared food after the member's queued change was made.
        await PushAsync(owner, Upsert(Guid.NewGuid(), name + " 2", null, "2026-11-01T14:00:00Z"));
        var results = await PushAsync(member, Upsert(Guid.NewGuid(), name, true, "2026-11-01T13:00:00Z"));

        Assert.Equal("Superseded", results[0].GetProperty("status").GetString());
        var seen = SyncFood(await PullAsync(member), name + " 2")!.Value;
        Assert.True(seen.GetProperty("isFavorite").GetBoolean());
        Assert.False(SyncFood(await PullAsync(owner), name + " 2")!.Value.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task SyncedFavouriteMayFollowTheUpsertThatCreatesTheFoodInTheSameBatch()
    {
        var uid = Guid.NewGuid();
        var name = $"{Api.Token()} котлета";
        using var member = await MemberAsync();
        var results = await PushAsync(
            member,
            SetFavouriteOp(Guid.NewGuid(), uid, true, "2026-11-01T12:00:01Z"),
            new
            {
                opId = Guid.NewGuid(),
                type = "UpsertFood",
                editedAt = "2026-11-01T12:00:00Z",
                food = new { uid, name, basis = "Per100g", kcal = 220m, protein = 14m, fat = 12m, carbs = 12m, isArchived = false, source = "Manual", portions = Array.Empty<object>() },
            });
        Assert.Equal("Applied", results[0].GetProperty("status").GetString());
        Assert.Equal("Applied", results[1].GetProperty("status").GetString());
        Assert.True(SyncFood(await PullAsync(member), name)!.Value.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task SyncedEntryCountsUseOnlyForTheUserWhoLoggedItAndReplayDoesNotCountAgain()
    {
        var word = Api.Token();
        var name = $"{word} йогурт";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        await Api.CreateFoodAsync(owner, name);
        var uid = await UidAsync(member, name);
        var op = EntryOp(Guid.NewGuid(), uid, "2026-11-01T09:15:00Z");

        Assert.Equal("Applied", (await PushAsync(member, op))[0].GetProperty("status").GetString());
        await PushAsync(member, op);

        var mine = SyncFood(await PullAsync(member), name)!.Value;
        Assert.Equal(1, mine.GetProperty("useCount").GetInt32());
        Assert.Equal(DateTime.Parse("2026-11-01T09:15:00Z", System.Globalization.CultureInfo.InvariantCulture).ToUniversalTime(), mine.GetProperty("lastUsedAt").GetDateTime().ToUniversalTime());
        var theirs = SyncFood(await PullAsync(owner), name)!.Value;
        Assert.Equal(0, theirs.GetProperty("useCount").GetInt32());
        Assert.Equal(JsonValueKind.Null, theirs.GetProperty("lastUsedAt").ValueKind);
    }

    [Fact]
    public async Task OtherUsersUsageDoesNotAppearInAUsersIncrementalPull()
    {
        var word = Api.Token();
        var name = $"{word} сыр";
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var food = await Api.CreateFoodAsync(owner, name);
        var memberCursor = (await PullAsync(member)).GetProperty("cursor").GetInt64();
        var ownerCursor = (await PullAsync(owner)).GetProperty("cursor").GetInt64();

        await Api.LogGramsAsync(owner, food.Id(), 40);
        await SetFavouriteAsync(owner, food.Id(), true);

        Assert.Empty((await PullAsync(member, memberCursor)).GetProperty("foods").EnumerateArray());
        var ownerFood = SyncFood(await PullAsync(owner, ownerCursor), name)!.Value;
        Assert.Equal(1, ownerFood.GetProperty("useCount").GetInt32());
        Assert.True(ownerFood.GetProperty("isFavorite").GetBoolean());
    }

    [Fact]
    public async Task ArchivingAndCatalogueEditsStaySharedWhileTheStateStaysPrivate()
    {
        var word = Api.Token();
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var food = await Api.CreateFoodAsync(owner, $"{word} хлеб");
        await SetFavouriteAsync(member, food.Id(), true);
        await Api.LogGramsAsync(member, food.Id(), 30);

        using var archive = await owner.DeleteAsync(new Uri($"/api/foods/{food.Id()}", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NoContent, archive.StatusCode);

        Assert.Empty(await SearchNamesAsync(member, word));
        var archived = SyncFood(await PullAsync(member), $"{word} хлеб")!.Value;
        Assert.True(archived.GetProperty("isArchived").GetBoolean());
        Assert.True(archived.GetProperty("isFavorite").GetBoolean());
        Assert.Equal(1, archived.GetProperty("useCount").GetInt32());
    }
}
