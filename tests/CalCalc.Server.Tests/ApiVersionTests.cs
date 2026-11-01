using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Infrastructure;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

public sealed class ApiVersionTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    // No feature endpoints exist yet in M1; the version check runs before routing,
    // so any /api path other than health exercises it.
    private const string ApiPath = "/api/foods";

    [Fact]
    public async Task MismatchedHeaderAnswersConflictWithReload()
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Get, ApiPath);
        request.Headers.Add(ApiVersion.HeaderName, "2");

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("1", Assert.Single(response.Headers.GetValues(ApiVersion.HeaderName)));
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.True(body.RootElement.GetProperty("reload").GetBoolean());
    }

    [Fact]
    public async Task MissingHeaderPasses()
    {
        using var client = factory.CreateClient();

        using var response = await client.GetAsync(new Uri(ApiPath, UriKind.Relative));

        // The request reaches routing; the endpoint itself arrives in M3.
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Equal("1", Assert.Single(response.Headers.GetValues(ApiVersion.HeaderName)));
    }

    [Fact]
    public async Task MatchingHeaderPasses()
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Get, ApiPath);
        request.Headers.Add(ApiVersion.HeaderName, "1");

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task HealthReturnsOkAndIgnoresVersionHeader()
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/health");
        request.Headers.Add(ApiVersion.HeaderName, "2");

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(response.Headers.Contains(ApiVersion.HeaderName));
        var health = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("ok", health.GetProperty("status").GetString());
        Assert.Equal(1, health.GetProperty("apiVersion").GetInt32());
        Assert.Equal("ok", health.GetProperty("database").GetString());
    }

    [Fact]
    public void TestConfigurationPointsStorageAtTempFolder()
    {
        var storage = factory.Services.GetRequiredService<StorageOptions>();

        Assert.Equal(Path.GetFullPath(factory.DataFolder), storage.DataFolder);
        Assert.Equal(Path.GetFullPath(factory.BackupFolder), storage.BackupFolder);
    }
}
