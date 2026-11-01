using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

public sealed class ManufacturerEndpointsTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private static async Task<(HttpStatusCode Status, JsonElement Body)> CreateAsync(HttpClient client, string name)
    {
        using var response = await client.PostAsJsonAsync("/api/manufacturers", new { name });
        return (response.StatusCode, await response.Content.ReadFromJsonAsync<JsonElement>());
    }

    [Fact]
    public async Task CreateWithDifferentlyCasedDuplicateReturnsExisting()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();

        var (firstStatus, first) = await CreateAsync(client, $"Grow Food {token}");
        var (secondStatus, second) = await CreateAsync(client, $"  grow   FOOD {token.ToUpperInvariant()} ");

        Assert.Equal(HttpStatusCode.Created, firstStatus);
        Assert.Equal(HttpStatusCode.OK, secondStatus);
        Assert.Equal(first.Id(), second.Id());
        Assert.Equal($"Grow Food {token}", second.GetProperty("name").GetString());
    }

    [Fact]
    public async Task CreateMatchingArchivedManufacturerUnarchivesIt()
    {
        using var client = factory.CreateClient();
        var name = $"Danone {Api.Token()}";
        var (_, created) = await CreateAsync(client, name);
        using var archive = await client.DeleteAsync(new Uri($"/api/manufacturers/{created.Id()}", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NoContent, archive.StatusCode);
        Assert.Empty((await Api.GetJsonAsync(client, $"/api/manufacturers?q={Uri.EscapeDataString(name)}")).EnumerateArray());

        var (status, again) = await CreateAsync(client, name.ToLowerInvariant());

        Assert.Equal(HttpStatusCode.OK, status);
        Assert.Equal(created.Id(), again.Id());
        var found = await Api.GetJsonAsync(client, $"/api/manufacturers?q={Uri.EscapeDataString(name)}");
        Assert.Equal(created.Id(), Assert.Single(found.EnumerateArray()).Id());
    }

    [Fact]
    public async Task RenameToExistingNameIsConflict()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await CreateAsync(client, $"Vkusvill {token}");
        var (_, other) = await CreateAsync(client, $"Prostokvashino {token}");

        using var response = await client.PutAsJsonAsync($"/api/manufacturers/{other.Id()}", new { name = $"VKUSVILL {token}" });

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("conflict", body.GetProperty("category").GetString());
    }

    [Fact]
    public async Task RenameChangesNameAndKeepsId()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        var (_, created) = await CreateAsync(client, $"Teremok {token}");

        using var response = await client.PutAsJsonAsync($"/api/manufacturers/{created.Id()}", new { name = $"Теремок {token}" });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var renamed = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(created.Id(), renamed.Id());
        Assert.Equal($"Теремок {token}", renamed.GetProperty("name").GetString());
    }

    [Fact]
    public async Task SearchPutsStartsWithBeforeContainsThenName()
    {
        using var client = factory.CreateClient();
        var token = Api.Token();
        await CreateAsync(client, $"Fresh {token} Kitchen");
        await CreateAsync(client, $"{token} Bakery");
        await CreateAsync(client, $"Best {token} Foods");

        var results = await Api.GetJsonAsync(client, $"/api/manufacturers?q={token}");

        Assert.Equal(
            [$"{token} Bakery", $"Best {token} Foods", $"Fresh {token} Kitchen"],
            results.EnumerateArray().Select(r => r.GetProperty("name").GetString()));
    }

    [Fact]
    public async Task CreateWithoutNameIsRejected()
    {
        using var client = factory.CreateClient();
        using var response = await client.PostAsJsonAsync("/api/manufacturers", new { name = " " });
        Assert.Equal(["name"], await Api.ErrorKeysAsync(response));
    }
}
