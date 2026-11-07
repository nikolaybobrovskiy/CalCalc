using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

public class IsolationTests : IClassFixture<TestAppFactory>
{
    private readonly TestAppFactory factory;
    public IsolationTests(TestAppFactory factory) => this.factory = factory;

    private async Task<HttpClient> MemberAsync()
    {
        using var admin = factory.CreateClient();
        var username = Api.Token();
        using var create = await admin.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        return await factory.LoginAsync(username, "member-password-123!");
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ForeignEntryIdsCannotBeReplayedUpdatedDeletedOrPushed(bool tombstone)
    {
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var id = Guid.NewGuid();
        var body = new { id, date = "2026-11-01", quick = new { kcal = 321, note = "secret-owner-note" } };
        Assert.Equal(HttpStatusCode.Created, (await owner.PostAsJsonAsync("/api/entries", body)).StatusCode);
        if (tombstone) Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync($"/api/entries/{id}")).StatusCode);
        using var replay = await member.PostAsJsonAsync("/api/entries", body);
        Assert.Equal(HttpStatusCode.Conflict, replay.StatusCode);
        Assert.DoesNotContain("secret-owner-note", await replay.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.NotFound, (await member.PutAsJsonAsync($"/api/entries/{id}", new { date = "2026-11-02" })).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await member.DeleteAsync($"/api/entries/{id}")).StatusCode);
        foreach (var op in new object[] {
            new { opId = Guid.NewGuid(), type = "UpsertEntry", editedAt = "2026-11-01T12:00:00Z", entry = new { id, date = "2026-11-01", kind = "Quick", quick = new { kcal = 9 } } },
            new { opId = Guid.NewGuid(), type = "DeleteEntry", editedAt = "2026-11-01T12:00:00Z", entryId = id } })
        {
            using var push = await member.PostAsJsonAsync("/api/sync/push", new { ops = new[] { op } });
            Assert.Equal(HttpStatusCode.OK, push.StatusCode);
            var result = await push.Content.ReadFromJsonAsync<JsonElement>();
            Assert.Equal("Rejected", result.GetProperty("results")[0].GetProperty("status").GetString());
        }
    }

    [Fact]
    public async Task SyncOperationIdsArePrivateToEachUser()
    {
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var opId = Guid.NewGuid();
        var ownerEntry = Guid.NewGuid();
        var memberEntry = Guid.NewGuid();
        foreach (var pair in new[] { (Client: owner, Id: ownerEntry), (Client: member, Id: memberEntry) })
        {
            using var response = await pair.Client.PostAsJsonAsync("/api/sync/push", new { ops = new[] { new { opId, type = "UpsertEntry", editedAt = "2026-11-01T12:00:00Z", entry = new { id = pair.Id, date = "2026-11-01", kind = "Quick", quick = new { kcal = 11 } } } } });
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        var pull = await member.GetStringAsync("/api/sync/pull?since=0&entriesFrom=2026-01-01");
        Assert.Contains(memberEntry.ToString(), pull, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(ownerEntry.ToString(), pull, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task DaysAndSyncOnlyExposeOwnEntriesIncludingTombstones()
    {
        using var owner = factory.CreateClient();
        using var member = await MemberAsync();
        var marker = "private-" + Api.Token();
        var id = Guid.NewGuid();
        Assert.Equal(HttpStatusCode.Created, (await owner.PostAsJsonAsync("/api/entries", new { id, date = "2026-11-01", quick = new { kcal = 333, note = marker } })).StatusCode);
        var days = await member.GetStringAsync("/api/days/2026-11-01");
        Assert.DoesNotContain(marker, days, StringComparison.Ordinal);
        var pull = await member.GetStringAsync("/api/sync/pull?since=0&entriesFrom=2026-01-01");
        Assert.DoesNotContain(id.ToString(), pull, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync($"/api/entries/{id}")).StatusCode);
        Assert.DoesNotContain(id.ToString(), await member.GetStringAsync("/api/sync/pull?since=0&entriesFrom=2026-01-01"), StringComparison.OrdinalIgnoreCase);
        Assert.Contains(id.ToString(), await owner.GetStringAsync("/api/sync/pull?since=0&entriesFrom=2026-01-01"), StringComparison.OrdinalIgnoreCase);
    }
}
