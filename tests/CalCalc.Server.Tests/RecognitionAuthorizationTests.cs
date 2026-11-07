using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;

namespace CalCalc.Server.Tests;

/// <summary>Enabled users share the Hermes connection while keeping their CalCalc identities.</summary>
public sealed class RecognitionAuthorizationTests : IClassFixture<EntryTextAppFactory>
{
    private readonly EntryTextAppFactory _factory;

    public RecognitionAuthorizationTests(EntryTextAppFactory factory)
    {
        _factory = factory;
        factory.Hermes.Reset();
        factory.OpenFoodFacts.Reset();
    }

    [Theory]
    [InlineData("", false)]
    [InlineData("/by-name", false)]
    [InlineData("/entry-text", false)]
    [InlineData("", true)]
    [InlineData("/by-name", true)]
    [InlineData("/entry-text", true)]
    public async Task EnabledUsersUseTheSharedHermesConnection(string suffix, bool isAdmin)
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await _factory.LoginAsync(username, "member-password-123!");
        _factory.Hermes.EnqueueAnswer(suffix == "/entry-text"
            ? """{"items":[{"foodUid":null,"spokenName":"oats","amount":100,"unit":"g"}]}"""
            : """{"kind":"label","name":"Oats","basis":"Per100g","kcal":110,"protein":4.2,"fat":1.1,"carbs":21.3,"portionGrams":null,"manufacturer":null,"composition":null}""");
        using var form = new MultipartFormDataContent();
        var image = new ByteArrayContent([0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0]);
        image.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/jpeg");
        form.Add(image, "image", "label.jpg");
        using var json = JsonContent.Create(new { name = "Oats", text = "100 grams of oats", date = "2026-11-04" });

        using var response = await member.PostAsync(new Uri($"/api/recognitions{suffix}", UriKind.Relative), suffix == "" ? form : json);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var upstream = Assert.Single(_factory.Hermes.Requests);
        Assert.Equal($"Bearer {RecognitionAppFactory.ApiKey}", upstream.Authorization);
        using var sent = JsonDocument.Parse(upstream.Body);
        Assert.Equal("openrouter", sent.RootElement.GetProperty("provider").GetString());
        Assert.Equal("test-vision-model", sent.RootElement.GetProperty("model").GetString());
    }

    [Theory]
    [InlineData("")]
    [InlineData("/by-name")]
    [InlineData("/entry-text")]
    public async Task SharedConnectionStillValidatesEachUsersRequest(string suffix)
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await _factory.LoginAsync(username, "member-password-123!");
        using var content = new StringContent("not JSON or multipart", Encoding.UTF8, "application/json");

        using var response = await member.PostAsync(new Uri("/api/recognitions" + suffix, UriKind.Relative), content);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task EnabledUsersCanCheckTheSharedHermesConnection()
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = true });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await _factory.LoginAsync(username, "member-password-123!");

        _factory.Hermes.EnqueueJson(HttpStatusCode.OK, """{"data":[]}""");
        using var response = await member.GetAsync("/api/health/hermes");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Single(_factory.Hermes.Requests);
        Assert.True((await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("enabled").GetBoolean());
    }

    [Fact]
    public async Task HealthAdvertisesAiControlsForAllEnabledUsers()
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await _factory.LoginAsync(username, "member-password-123!");
        using var anonymous = _factory.CreateAnonymousClient();

        foreach (var pair in new[] { (Client: owner, Enabled: true), (Client: member, Enabled: true), (Client: anonymous, Enabled: false) })
        {
            var health = await Api.GetJsonAsync(pair.Client, "/api/health");
            Assert.Equal(pair.Enabled, health.GetProperty("recognitionEnabled").GetBoolean());
            Assert.Equal(pair.Enabled, health.GetProperty("voiceEntryEnabled").GetBoolean());
        }
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task DisabledUsersCannotUseTheSharedHermesConnection()
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var id = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        using var member = await _factory.LoginAsync(username, "member-password-123!");
        using var disabled = await owner.PutAsJsonAsync($"/api/admin/users/{id}", new { username, isAdmin = false, isEnabled = false });
        Assert.Equal(HttpStatusCode.OK, disabled.StatusCode);

        foreach (var suffix in new[] { "", "/by-name", "/entry-text" })
        {
            using var response = await member.PostAsJsonAsync("/api/recognitions" + suffix, new { name = "Oats", text = "100 grams of oats" });
            Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        }
        using var health = await member.GetAsync("/api/health/hermes");
        Assert.Equal(HttpStatusCode.Unauthorized, health.StatusCode);
        Assert.Empty(_factory.Hermes.Requests);
    }

    [Fact]
    public async Task NonOwnerRetainsManualDiarySharedCatalogueAndOpenFoodFacts()
    {
        using var owner = _factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await _factory.LoginAsync(username, "member-password-123!");
        var food = await Api.CreateFoodAsync(member, "member-shared-" + Api.Token());
        await Api.LogGramsAsync(member, food.Id(), 123, "2026-11-04");
        var shared = await Api.GetJsonAsync(owner, $"/api/foods/{food.Id()}");
        Assert.Equal(food.Id(), shared.Id());
        _factory.OpenFoodFacts.EnqueueJson(HttpStatusCode.OK,
            """{"code":"4600605012345","status":0,"status_verbose":"product not found"}""");

        using var lookup = await member.GetAsync(new Uri("/api/barcodes/4600605012345/openfoodfacts", UriKind.Relative));

        Assert.Equal(HttpStatusCode.NotFound, lookup.StatusCode);
        Assert.Equal("not_found", (await lookup.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("category").GetString());
        Assert.Single(_factory.OpenFoodFacts.Requests);
        Assert.Empty(_factory.Hermes.Requests);
    }
}
