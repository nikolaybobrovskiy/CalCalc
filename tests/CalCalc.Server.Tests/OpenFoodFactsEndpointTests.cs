using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using CalCalc.Server.Features.OpenFoodFacts;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

/// <summary>A clock the tests move by hand.</summary>
public sealed class ManualTimeProvider : TimeProvider
{
    private DateTimeOffset _now = new(2026, 11, 3, 12, 0, 0, TimeSpan.Zero);

    public override DateTimeOffset GetUtcNow() => _now;

    public void Advance(TimeSpan by) => _now += by;
}

/// <summary>The test app with a contact set, a short timeout and a clock the tests move.</summary>
public sealed class OpenFoodFactsAppFactory : TestAppFactory
{
    public const string Contact = "calcalc-tests@example.org";

    public ManualTimeProvider Clock { get; } = new();

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["OpenFoodFacts:BaseUrl"] = "https://off.test",
                ["OpenFoodFacts:ContactEmail"] = Contact,
                // Short, so the timeout test does not wait 8 s.
                ["OpenFoodFacts:TimeoutSeconds"] = "1",
            }));
        builder.ConfigureTestServices(services => services.AddSingleton<TimeProvider>(Clock));
    }
}

/// <summary>
/// <c>GET /api/barcodes/{barcode}/openfoodfacts</c> with Open Food Facts replaced by a fake handler
/// (design item 68). Each test starts more than a minute after the previous one, so the rate limit
/// starts empty.
/// </summary>
public sealed class OpenFoodFactsEndpointTests : IClassFixture<OpenFoodFactsAppFactory>, IAsyncLifetime
{
    private const string Code = "4600605012345";

    private const string Kefir = """
        {"code":"4600605012345","status":1,"status_verbose":"product found",
         "product":{"code":"4600605012345","product_name":"Kefir 2.5%","brands":"Простоквашино","quantity":"900 g",
          "product_quantity_unit":"g",
          "nutriments":{"energy-kcal_100g":53,"proteins_100g":2.9,"fat_100g":2.5,"carbohydrates_100g":4}}}
        """;

    private readonly OpenFoodFactsAppFactory _factory;
    private readonly HttpClient _client;
    private DatabaseState _before = null!;

    public OpenFoodFactsEndpointTests(OpenFoodFactsAppFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
        factory.OpenFoodFacts.Reset();
        factory.Clock.Advance(TimeSpan.FromMinutes(5));
    }

    public async Task InitializeAsync() => _before = await DatabaseState.ReadAsync(_factory);

    /// <summary>Nothing is written to the database in any case.</summary>
    public async Task DisposeAsync()
    {
        Assert.Equal(_before, await DatabaseState.ReadAsync(_factory));
        _client.Dispose();
    }

    private Task<HttpResponseMessage> LookUpAsync(string code = Code) =>
        _client.GetAsync(new Uri($"/api/barcodes/{Uri.EscapeDataString(code)}/openfoodfacts", UriKind.Relative));

    private static async Task<string?> CategoryAsync(HttpResponseMessage response) =>
        (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("category").GetString();

    private void EnqueueFound(int count = 1)
    {
        for (var i = 0; i < count; i++)
        {
            _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.OK, Kefir);
        }
    }

    [Fact]
    public async Task FoundProductAnswersTheProposalAndTheRequestedCode()
    {
        EnqueueFound();

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(Code, body.GetProperty("barcode").GetString());
        var proposal = body.GetProperty("proposal");
        Assert.Equal("Kefir 2.5%", proposal.GetProperty("name").GetString());
        Assert.Equal("Простоквашино", proposal.GetProperty("manufacturer").GetString());
        Assert.Equal("Per100g", proposal.GetProperty("basis").GetString());
        Assert.Equal(53m, proposal.Dec("kcal"));
        Assert.Equal(2.9m, proposal.Dec("protein"));
        Assert.Equal(2.5m, proposal.Dec("fat"));
        Assert.Equal(4m, proposal.Dec("carbs"));
        Assert.Empty(body.GetProperty("missing").EnumerateArray());
        Assert.False(body.GetProperty("kcalFromKj").GetBoolean());
        Assert.Equal("grams", body.GetProperty("unit").GetString());

        var request = Assert.Single(_factory.OpenFoodFacts.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal("off.test", request.Uri!.Host);
        Assert.Equal("/api/v2/product/4600605012345", request.Uri.AbsolutePath);
        var fields = System.Web.HttpUtility.ParseQueryString(request.Uri.Query)["fields"]!.Split(',');
        Assert.Contains("quantity", fields);
        Assert.Contains("product_quantity_unit", fields);
        Assert.Contains("nutriments", fields);
        Assert.Contains("product_name", fields);
        Assert.Matches(@"^CalCalc/[0-9][0-9A-Za-z.\-]* \(calcalc-tests@example\.org\)$", request.UserAgent);
        Assert.Equal("application/json", request.Accept);
    }

    [Fact]
    public async Task UpcAIsLookedUpByItsThirteenDigitForm()
    {
        EnqueueFound();

        using var response = await LookUpAsync("036000291452");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("0036000291452", (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("barcode").GetString());
        Assert.Equal("/api/v2/product/0036000291452", Assert.Single(_factory.OpenFoodFacts.Requests).Uri!.AbsolutePath);
    }

    [Fact]
    public async Task InvalidCodeIsAValidationErrorAndNothingIsSent()
    {
        using var response = await LookUpAsync("4600605012346");

        Assert.Equal(["Barcode check digit doesn't match: check the digits"], await Api.ErrorsAsync(response, "barcode"));
        Assert.Empty(_factory.OpenFoodFacts.Requests);
    }

    [Fact]
    public async Task OffNotFoundIsNotFound()
    {
        _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.NotFound, """{"code":"4600605012345","status":0,"status_verbose":"product not found"}""");

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Equal("not_found", await CategoryAsync(response));
    }

    [Fact]
    public async Task StatusZeroWithOkIsNotFound()
    {
        _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.OK, """{"code":"4600605012345","status":0,"status_verbose":"product not found"}""");

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Equal("not_found", await CategoryAsync(response));
    }

    [Fact]
    public async Task OffRateLimitIsPassedOn()
    {
        _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.TooManyRequests, """{"error":"too many requests"}""");

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode);
        Assert.Equal("rate_limited", await CategoryAsync(response));
    }

    [Fact]
    public async Task ElevenLookupsInAMinuteAreLimitedAndTheLimitRollsOn()
    {
        EnqueueFound(11);
        for (var i = 0; i < 10; i++)
        {
            using var ok = await LookUpAsync();
            Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        }

        _factory.Clock.Advance(TimeSpan.FromSeconds(59));
        using (var limited = await LookUpAsync())
        {
            Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
            Assert.Equal("rate_limited", await CategoryAsync(limited));
        }

        Assert.Equal(10, _factory.OpenFoodFacts.Requests.Count);

        _factory.Clock.Advance(TimeSpan.FromSeconds(2));
        using (var sent = await LookUpAsync())
        {
            Assert.Equal(HttpStatusCode.OK, sent.StatusCode);
        }

        Assert.Equal(11, _factory.OpenFoodFacts.Requests.Count);
    }

    [Fact]
    public async Task TenLookupsJustBeforeAMinuteEdgeStillLimitTheNextOneAfterIt()
    {
        // At 0:55 of some minute, ten lookups; at 1:05 an eleventh. A window that restarts each
        // minute would let it through.
        var now = _factory.Clock.GetUtcNow();
        _factory.Clock.Advance(TimeSpan.FromSeconds(60 - now.Second + 55));
        EnqueueFound(10);
        for (var i = 0; i < 10; i++)
        {
            using var ok = await LookUpAsync();
            Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        }

        _factory.Clock.Advance(TimeSpan.FromSeconds(10));
        using var limited = await LookUpAsync();

        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.Equal(10, _factory.OpenFoodFacts.Requests.Count);
    }

    [Fact]
    public async Task InvalidCodesDoNotCountAgainstTheLimit()
    {
        for (var i = 0; i < 12; i++)
        {
            using var invalid = await LookUpAsync("46006050123");
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        }

        EnqueueFound();
        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task ServerErrorIsUpstreamError()
    {
        _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.InternalServerError, """{"error":"oops"}""");

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        Assert.Equal("upstream_error", await CategoryAsync(response));
    }

    [Fact]
    public async Task AnswerThatIsNotJsonIsInvalidResponse()
    {
        _factory.OpenFoodFacts.Enqueue((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("<html>Maintenance</html>", Encoding.UTF8, "text/html"),
        }));

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        Assert.Equal("invalid_response", await CategoryAsync(response));
    }

    [Fact]
    public async Task SlowAnswerIsATimeout()
    {
        _factory.OpenFoodFacts.Enqueue(async (_, cancellationToken) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(10), cancellationToken);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Kefir, Encoding.UTF8, "application/json") };
        });

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.GatewayTimeout, response.StatusCode);
        Assert.Equal("timeout", await CategoryAsync(response));
    }

    [Fact]
    public async Task ConnectionFailureIsUnreachable()
    {
        _factory.OpenFoodFacts.Enqueue((_, _) => throw new HttpRequestException("No such host is known."));

        using var response = await LookUpAsync();

        Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
        Assert.Equal("unreachable", await CategoryAsync(response));
    }

    [Fact]
    public async Task TurnedOffIsDisabledAndNothingIsSent()
    {
        await using var off = _factory.WithWebHostBuilder(builder => builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?> { ["OpenFoodFacts:Enabled"] = "false" })));
        using var client = await TestAppFactory.AuthenticateAsync(off.CreateClient());

        using var response = await client.GetAsync(new Uri($"/api/barcodes/{Code}/openfoodfacts", UriKind.Relative));
        var health = await Api.GetJsonAsync(client, "/api/health");

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.Equal("disabled", await CategoryAsync(response));
        Assert.False(health.GetProperty("openFoodFactsEnabled").GetBoolean());
        Assert.Empty(_factory.OpenFoodFacts.Requests);
    }
}
