using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

/// <summary>The test app with all Hermes settings filled; Hermes itself is the fake handler.</summary>
public sealed class RecognitionAppFactory : TestAppFactory
{
    public const string ApiKey = "test-key-123";

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Hermes:BaseUrl"] = "http://hermes.test:8642",
                ["Hermes:ApiKey"] = ApiKey,
                ["Hermes:Provider"] = "openrouter",
                ["Hermes:Model"] = "test-vision-model",
                ["Hermes:ReasoningEffort"] = "medium",
                // Short, so the timeout test does not wait a minute.
                ["Hermes:TimeoutSeconds"] = "2",
                ["Hermes:MaxImageBytes"] = "50000",
            }));
    }
}

public sealed class RecognitionEndpointTests : IClassFixture<RecognitionAppFactory>, IAsyncLifetime
{
    private readonly RecognitionAppFactory _factory;
    private readonly HttpClient _client;
    private DatabaseState _before = null!;

    public RecognitionEndpointTests(RecognitionAppFactory factory)
    {
        _factory = factory;
        _client = factory.CreateClient();
        factory.Hermes.Reset();
    }

    /// <summary>A small JPEG-looking file: the JPEG start bytes and some filler.</summary>
    private static byte[] Jpeg(int size = 2000)
    {
        var bytes = new byte[size];
        bytes[0] = 0xFF;
        bytes[1] = 0xD8;
        bytes[2] = 0xFF;
        bytes[3] = 0xE0;
        for (var i = 4; i < size; i++)
        {
            bytes[i] = (byte)(i % 251);
        }

        return bytes;
    }

    private static string Label(string name, string? manufacturer, int kcal = 110) =>
        JsonSerializer.Serialize(new
        {
            kind = "label",
            name,
            basis = "Per100g",
            kcal,
            protein = 7.5,
            fat = 3.6,
            carbs = 11.8,
            portionGrams = (decimal?)null,
            manufacturer,
            composition = (string?)null,
        });

    private async Task<HttpResponseMessage> PostImageAsync(byte[] image, string fileName = "label.jpg", string fileType = "image/jpeg")
    {
        using var form = new MultipartFormDataContent();
        var file = new ByteArrayContent(image);
        file.Headers.ContentType = new MediaTypeHeaderValue(fileType);
        form.Add(file, "image", fileName);
        return await _client.PostAsync(new Uri("/api/recognitions", UriKind.Relative), form);
    }

    private static async Task<JsonElement> ProblemAsync(HttpResponseMessage response, HttpStatusCode status, string category)
    {
        Assert.Equal(status, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal(category, body.GetProperty("category").GetString());
        Assert.False(string.IsNullOrEmpty(body.GetProperty("correlationId").GetString()));
        return body;
    }

    private async Task<int> CreateManufacturerAsync(string name)
    {
        using var response = await _client.PostAsJsonAsync("/api/manufacturers", new { name });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>()).Id();
    }

    [Fact]
    public async Task MatchesExistingFoodAndManufacturer()
    {
        var token = Api.Token();
        var manufacturerId = await CreateManufacturerAsync($"Danone {token}");
        var food = await Api.CreateFoodAsync(_client, $"Творожок {token}", b => b["manufacturerId"] = manufacturerId);
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label($"Творожок {token}", $"  DANONE {token} "));

        using var response = await PostImageAsync(Jpeg());

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.False(string.IsNullOrEmpty(body.GetProperty("correlationId").GetString()));
        Assert.Equal(manufacturerId, body.GetProperty("manufacturerId").GetInt32());
        var proposal = body.GetProperty("proposal");
        Assert.Equal("label", proposal.GetProperty("kind").GetString());
        Assert.Equal("Per100g", proposal.GetProperty("basis").GetString());
        Assert.Equal(110m, proposal.Dec("kcal"));
        var candidate = Assert.Single(body.GetProperty("candidates").EnumerateArray());
        Assert.Equal(food.Id(), candidate.Id());
        Assert.Equal($"Danone {token}", candidate.GetProperty("manufacturerName").GetString());
    }

    [Fact]
    public async Task ManufacturersFoodsRankBeforeFavouriteFromAnotherManufacturer()
    {
        var token = Api.Token();
        var danone = await CreateManufacturerAsync($"Danone {token}");
        var other = await CreateManufacturerAsync($"Простоквашино {token}");
        var favourite = await Api.CreateFoodAsync(_client, $"Йогурт {token} клубника", b =>
        {
            b["manufacturerId"] = other;
            b["isFavorite"] = true;
        });
        var fromDanone = await Api.CreateFoodAsync(_client, $"Йогурт {token} персик", b => b["manufacturerId"] = danone);
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label($"Йогурт {token}", $"Danone {token}"));

        using var response = await PostImageAsync(Jpeg());

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        var ids = body.GetProperty("candidates").EnumerateArray().Select(c => c.Id()).ToList();
        Assert.Equal([fromDanone.Id(), favourite.Id()], ids);
    }

    [Fact]
    public async Task NoMatchReturnsEmptyCandidates()
    {
        var token = Api.Token();
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label($"Сырок глазированный {token}", $"Неизвестный {token}"));

        using var response = await PostImageAsync(Jpeg());

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Empty(body.GetProperty("candidates").EnumerateArray());
        Assert.Equal(JsonValueKind.Null, body.GetProperty("manufacturerId").ValueKind);
    }

    [Fact]
    public async Task SendsBearerHeaderProviderAndModelWithoutTemperature()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label($"Кефир {Api.Token()}", null));

        using var response = await PostImageAsync(Jpeg());

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var request = Assert.Single(_factory.Hermes.Requests);
        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("http://hermes.test:8642/v1/chat/completions", request.Uri!.ToString());
        Assert.Equal($"Bearer {RecognitionAppFactory.ApiKey}", request.Authorization);
        using var sent = JsonDocument.Parse(request.Body);
        var root = sent.RootElement;
        Assert.Equal("openrouter", root.GetProperty("provider").GetString());
        Assert.Equal("test-vision-model", root.GetProperty("model").GetString());
        Assert.Equal("medium", root.GetProperty("model_options").GetProperty("reasoning_effort").GetString());
        Assert.False(root.TryGetProperty("temperature", out _));
        Assert.False(root.TryGetProperty("response_format", out _));
        var messages = root.GetProperty("messages");
        Assert.Equal("system", messages[0].GetProperty("role").GetString());
        var imageUrl = messages[1].GetProperty("content").EnumerateArray()
            .Single(p => p.GetProperty("type").GetString() == "image_url")
            .GetProperty("image_url").GetProperty("url").GetString();
        Assert.StartsWith("data:image/jpeg;base64,", imageUrl, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HermesTimeoutIsTimeout()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueDelayed(TimeSpan.FromSeconds(30), Label("Кефир", null));

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.GatewayTimeout, "timeout");

        // The gate is free again once CalCalc stops waiting.
        _factory.Hermes.EnqueueAnswer(Label($"Кефир {Api.Token()}", null));
        using var next = await PostImageAsync(Jpeg());
        Assert.Equal(HttpStatusCode.OK, next.StatusCode);
    }

    [Fact]
    public async Task GarbageIsInvalidResponse()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueJson(HttpStatusCode.OK, "<html>not json</html>");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "invalid_response");
    }

    [Fact]
    public async Task AnswerThatIsNotAProposalIsInvalidResponse()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer("The label says 110 kcal per 100 g.");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "invalid_response");
    }

    [Fact]
    public async Task FinishReasonLengthIsInvalidResponse()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label("Кефир", null), finishReason: "length");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "invalid_response");
    }

    [Fact]
    public async Task EmptyContentIsInvalidResponse()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer("");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "invalid_response");
    }

    [Fact]
    public async Task HermesFailureFlagIsInvalidResponse()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer(Label("Кефир", null),
            hermesExtras: """{"completed":false,"partial":false,"failed":true,"error":"agent error","error_code":"agent_error"}""");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "invalid_response");
    }

    [Fact]
    public async Task UnauthorizedIsUpstreamError()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueJson(HttpStatusCode.Unauthorized, """{"error":{"message":"Invalid API key","type":"invalid_request_error"}}""");

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "upstream_error");
    }

    [Fact]
    public async Task ConnectionFailureIsUnreachable()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.Enqueue((_, _) => throw new HttpRequestException("Connection refused"));

        using var response = await PostImageAsync(Jpeg());

        await ProblemAsync(response, HttpStatusCode.BadGateway, "unreachable");
    }

    [Fact]
    public async Task UnreadableLabelIs422()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueAnswer("""{"kind":"unreadable","reason":"the photo is blurred"}""");

        using var response = await PostImageAsync(Jpeg());

        var body = await ProblemAsync(response, HttpStatusCode.UnprocessableEntity, "unreadable");
        Assert.Equal("the photo is blurred", body.GetProperty("reason").GetString());
    }

    [Fact]
    public async Task ConcurrentSecondRequestIsBusy()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _factory.Hermes.Enqueue(async (_, cancellationToken) =>
        {
            started.SetResult();
            await release.Task.WaitAsync(cancellationToken);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(FakeHttpMessageHandler.ChatCompletion(Label($"Кефир {Api.Token()}", null), "stop", null)),
            };
        });

        var first = PostImageAsync(Jpeg());
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));

        using (var second = await PostImageAsync(Jpeg()))
        {
            await ProblemAsync(second, HttpStatusCode.TooManyRequests, "busy");
        }

        release.SetResult();
        using var firstResponse = await first;
        Assert.Equal(HttpStatusCode.OK, firstResponse.StatusCode);
        Assert.Single(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task OversizeImageIs413()
    {
        _before = await DatabaseState.ReadAsync(_factory);

        using var response = await PostImageAsync(Jpeg(60_000));

        await ProblemAsync(response, HttpStatusCode.RequestEntityTooLarge, "image_too_large");
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task NonImageBytesAre415()
    {
        _before = await DatabaseState.ReadAsync(_factory);

        // Named and typed as a JPEG, but the bytes are text: only the first bytes count.
        using var response = await PostImageAsync("Nutrition facts: 110 kcal"u8.ToArray());

        await ProblemAsync(response, HttpStatusCode.UnsupportedMediaType, "unsupported_image");
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task PngAndWebpAreAccepted()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        byte[] png = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13];
        byte[] webp = [.. "RIFF"u8, 0x24, 0, 0, 0, .. "WEBPVP8 "u8];
        _factory.Hermes.EnqueueAnswer(Label($"Кефир {Api.Token()}", null));
        _factory.Hermes.EnqueueAnswer(Label($"Кефир {Api.Token()}", null));

        using var pngResponse = await PostImageAsync(png, "label.png", "image/png");
        using var webpResponse = await PostImageAsync(webp, "label.webp", "image/webp");

        Assert.Equal(HttpStatusCode.OK, pngResponse.StatusCode);
        Assert.Equal(HttpStatusCode.OK, webpResponse.StatusCode);
        var urls = _factory.Hermes.Requests.Select(r => r.Body).ToList();
        Assert.Contains("data:image/png;base64,", urls[0], StringComparison.Ordinal);
        Assert.Contains("data:image/webp;base64,", urls[1], StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissingImageFieldIs400()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        using var form = new MultipartFormDataContent { { new StringContent("hello"), "note" } };

        using var response = await _client.PostAsync(new Uri("/api/recognitions", UriKind.Relative), form);

        await ProblemAsync(response, HttpStatusCode.BadRequest, "bad_request");
    }

    [Theory]
    // The image section never ends: the body stops before the closing boundary.
    [InlineData("b1", "--b1\r\nContent-Disposition: form-data; name=\"image\"; filename=\"label.jpg\"\r\n\r\n\u00ff\u00d8\u00ff\u00e0 partial")]
    // Not multipart at all, although the header says so.
    [InlineData("b1", "just some text")]
    // A boundary longer than the 70 characters multipart allows.
    [InlineData("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "--x--")]
    public async Task MalformedMultipartIs400(string boundary, string body)
    {
        _before = await DatabaseState.ReadAsync(_factory);
        using var content = new ByteArrayContent(System.Text.Encoding.Latin1.GetBytes(body));
        content.Headers.TryAddWithoutValidation("Content-Type", $"multipart/form-data; boundary={boundary}");

        using var response = await _client.PostAsync(new Uri("/api/recognitions", UriKind.Relative), content);

        await ProblemAsync(response, HttpStatusCode.BadRequest, "bad_request");
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task HealthReportsRecognitionEnabled()
    {
        _before = await DatabaseState.ReadAsync(_factory);

        var health = await Api.GetJsonAsync(_client, "/api/health");

        Assert.True(health.GetProperty("recognitionEnabled").GetBoolean());
    }

    [Fact]
    public async Task HermesHealthCallsModelsWithBearerHeader()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueJson(HttpStatusCode.OK, """{"object":"list","data":[{"id":"hermes-agent","object":"model"}]}""");

        var health = await Api.GetJsonAsync(_client, "/api/health/hermes");

        Assert.True(health.GetProperty("enabled").GetBoolean());
        Assert.Equal("ok", health.GetProperty("status").GetString());
        var request = Assert.Single(_factory.Hermes.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal("http://hermes.test:8642/v1/models", request.Uri!.ToString());
        Assert.Equal($"Bearer {RecognitionAppFactory.ApiKey}", request.Authorization);
    }

    [Fact]
    public async Task HermesHealthReportsWrongKey()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueJson(HttpStatusCode.Unauthorized, """{"error":{"message":"Invalid API key"}}""");

        var health = await Api.GetJsonAsync(_client, "/api/health/hermes");

        Assert.Equal("unauthorized", health.GetProperty("status").GetString());
        Assert.Equal(401, health.GetProperty("httpStatus").GetInt32());
    }

    [Fact]
    public async Task HermesHealthIgnoresVersionHeader()
    {
        _before = await DatabaseState.ReadAsync(_factory);
        _factory.Hermes.EnqueueJson(HttpStatusCode.OK, """{"object":"list","data":[]}""");
        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/health/hermes");
        request.Headers.Add(ApiVersion.HeaderName, "3");

        using var response = await _client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(response.Headers.Contains(ApiVersion.HeaderName));
    }

    public Task InitializeAsync() => Task.CompletedTask;

    /// <summary>Every test: recognition never writes to the database.</summary>
    public async Task DisposeAsync()
    {
        _client.Dispose();
        if (_before is not null)
        {
            Assert.Equal(_before, await DatabaseState.ReadAsync(_factory));
        }
    }
}

/// <summary>The settings are partly filled or not usable: the feature stays off.</summary>
public sealed class RecognitionDisabledTests
{
    private sealed class PartialHermesFactory(Dictionary<string, string?> settings) : TestAppFactory
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.ConfigureAppConfiguration((_, configuration) => configuration.AddInMemoryCollection(settings));
        }
    }

    public static TheoryData<string, string, string, string> Settings => new()
    {
        { "", "", "", "" },
        { "http://hermes.test:8642", "", "openrouter", "test-vision-model" },
        { "http://hermes.test:8642", "test-key-123", "", "test-vision-model" },
        { "hermes.test:8642", "test-key-123", "openrouter", "test-vision-model" },
        { "ftp://hermes.test", "test-key-123", "openrouter", "test-vision-model" },
    };

    [Theory]
    [MemberData(nameof(Settings))]
    public async Task FeatureIsOffAndRecognitionsAre404(string baseUrl, string apiKey, string provider, string model)
    {
        await using var factory = new PartialHermesFactory(new Dictionary<string, string?>
        {
            ["Hermes:BaseUrl"] = baseUrl,
            ["Hermes:ApiKey"] = apiKey,
            ["Hermes:Provider"] = provider,
            ["Hermes:Model"] = model,
        });
        using var client = factory.CreateClient();

        var health = await Api.GetJsonAsync(client, "/api/health");
        var hermesHealth = await Api.GetJsonAsync(client, "/api/health/hermes");
        using var form = new MultipartFormDataContent { { new ByteArrayContent([0xFF, 0xD8, 0xFF, 0xE0, 1, 2]), "image", "label.jpg" } };
        using var response = await client.PostAsync(new Uri("/api/recognitions", UriKind.Relative), form);
        using var byName = await client.PostAsJsonAsync("/api/recognitions/by-name", new { name = "Кефир 2,5%" });

        Assert.Equal(HttpStatusCode.NotFound, byName.StatusCode);
        Assert.Equal("recognition_disabled", (await byName.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("category").GetString());

        Assert.False(health.GetProperty("recognitionEnabled").GetBoolean());
        Assert.Equal("disabled", hermesHealth.GetProperty("status").GetString());
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>();
        Assert.Equal("recognition_disabled", body.GetProperty("category").GetString());
        Assert.Empty(factory.Hermes.Requests);
    }
}

/// <summary>Row counts and the change counter: any write changes at least one of them.</summary>
internal sealed record DatabaseState(long ChangeCounter, int Foods, int Manufacturers, int Portions, int Entries, int SyncOps)
{
    public static async Task<DatabaseState> ReadAsync(TestAppFactory factory)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var counter = await db.SyncCounters.AsNoTracking().Where(c => c.Id == SyncCounter.SingleId).Select(c => c.Value).SingleOrDefaultAsync();
        return new DatabaseState(
            counter,
            await db.Foods.CountAsync(),
            await db.Manufacturers.CountAsync(),
            await db.Portions.CountAsync(),
            await db.Entries.CountAsync(),
            await db.SyncOps.CountAsync());
    }
}
