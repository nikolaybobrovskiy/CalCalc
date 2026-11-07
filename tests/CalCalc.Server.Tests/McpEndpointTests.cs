using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using CalCalc.Server.Data;
using CalCalc.Server.Features.Mcp;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;

namespace CalCalc.Server.Tests;

/// <summary>The test app with <c>Mcp:Token</c> set, so <c>/mcp</c> is on (design item 77).</summary>
public sealed class McpAppFactory : TestAppFactory
{
    public const string Token = "mcp-test-token-4600605012345";

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?> { ["Mcp:Token"] = Token }));
    }
}

/// <summary><c>/mcp</c> without <c>Mcp:Token</c>: the endpoint does not exist.</summary>
public sealed class McpOffTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    [Theory]
    [InlineData(null)]
    [InlineData(McpAppFactory.Token)]
    public async Task McpIs404WithoutAToken(string? token)
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Post, "/mcp")
        {
            Content = new StringContent("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""", Encoding.UTF8, "application/json"),
        };
        if (token is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }

        using var response = await client.SendAsync(request);
        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);

        // Not the front end's index.html either.
        using var get = await client.GetAsync(new Uri("/mcp", UriKind.Relative));
        Assert.Equal(HttpStatusCode.NotFound, get.StatusCode);
    }
}

/// <summary>The MCP endpoint and its two read-only tools, through the official MCP client.</summary>
public sealed class McpEndpointTests(McpAppFactory factory) : IClassFixture<McpAppFactory>
{
    private async Task<McpClient> ConnectAsync(string token = McpAppFactory.Token, HttpClient? client = null)
    {
        var http = client ?? factory.CreateAnonymousClient();
        var transport = new HttpClientTransport(
            new HttpClientTransportOptions
            {
                Endpoint = new Uri(http.BaseAddress!, "/mcp"),
                TransportMode = HttpTransportMode.StreamableHttp,
                AdditionalHeaders = new Dictionary<string, string> { ["Authorization"] = $"Bearer {token}" },
            },
            http,
            ownsHttpClient: true);
        return await McpClient.CreateAsync(transport);
    }

    private static JsonElement Json(CallToolResult result)
    {
        Assert.NotEqual(true, result.IsError);
        var text = Assert.IsType<TextContentBlock>(Assert.Single(result.Content)).Text;
        using var document = JsonDocument.Parse(text);
        return document.RootElement.Clone();
    }

    private async Task<Guid> UidAsync(int id)
    {
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        return await db.Foods.Where(f => f.Id == id).Select(f => f.Uid).SingleAsync();
    }

    [Theory]
    [InlineData(null)]
    [InlineData("Bearer wrong-token-4600605")]
    [InlineData("Basic bWNwOnRlc3Q=")]
    public async Task MissingOrWrongTokenIs401(string? authorization)
    {
        using var client = factory.CreateClient();
        using var request = new HttpRequestMessage(HttpMethod.Post, "/mcp")
        {
            Content = new StringContent("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""", Encoding.UTF8, "application/json"),
        };
        if (authorization is not null)
        {
            request.Headers.TryAddWithoutValidation("Authorization", authorization);
        }

        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal("Bearer", response.Headers.WwwAuthenticate.ToString());
    }

    [Fact]
    public async Task RightTokenListsExactlyTheTwoTools()
    {
        await using var mcp = await ConnectAsync();

        var tools = await mcp.ListToolsAsync();

        Assert.Equal(["recent_entries", "search_foods"], tools.Select(t => t.Name).Order(StringComparer.Ordinal));
        Assert.All(tools, t => Assert.True(t.ProtocolTool.Annotations?.ReadOnlyHint));
    }

    [Fact]
    public async Task SearchFoodsLeavesOutArchivedFoodsAndRanksOnlyByNameNotByAnyUsersFavourites()
    {
        var word = Api.Token();
        using var http = factory.CreateClient();
        var plain = await Api.CreateFoodAsync(http, $"{word} творог 5%");
        await Api.LogGramsAsync(http, plain.Id(), 180);
        var favourite = await Api.CreateFoodAsync(http, $"{word} творог 9%", b =>
        {
            b["isFavorite"] = true;
            b["standardPortionGrams"] = 180m;
            b["barcode"] = "4600605012345";
        });
        var archived = await Api.CreateFoodAsync(http, $"{word} творог 2%");
        using (var archive = await http.DeleteAsync(new Uri($"/api/foods/{archived.Id()}", UriKind.Relative)))
        {
            Assert.Equal(HttpStatusCode.NoContent, archive.StatusCode);
        }

        var before = await DatabaseState.ReadAsync(factory);
        await using var mcp = await ConnectAsync();

        var result = Json(await mcp.CallToolAsync("search_foods", new Dictionary<string, object?> { ["query"] = word }));

        var foods = result.EnumerateArray().ToList();
        Assert.Equal(2, foods.Count);
        // Name order, though the 9% food is the owner's favourite and the 5% one is the used one.
        Assert.Equal((await UidAsync(plain.Id())).ToString(), foods[0].GetProperty("uid").GetString());
        Assert.Equal((await UidAsync(favourite.Id())).ToString(), foods[1].GetProperty("uid").GetString());
        Assert.Equal($"{word} творог 9%", foods[1].GetProperty("name").GetString());
        Assert.Equal("Per100g", foods[1].GetProperty("basis").GetString());
        Assert.Equal(110m, foods[1].GetProperty("kcal").GetDecimal());
        Assert.Equal(4.2m, foods[1].GetProperty("protein").GetDecimal());
        Assert.Equal(180m, foods[1].GetProperty("standardPortionGrams").GetDecimal());
        Assert.Equal("4600605012345", foods[1].GetProperty("barcode").GetString());
        Assert.Equal(before, await DatabaseState.ReadAsync(factory));
    }

    [Fact]
    public async Task SearchFoodsRankingIgnoresTheLegacyOwnersAndEveryMembersFavouritesAndUsage()
    {
        var word = Api.Token();
        using var owner = factory.CreateClient();
        var buckwheat = await Api.CreateFoodAsync(owner, $"{word} гречка варёная");
        var rice = await Api.CreateFoodAsync(owner, $"{word} рис отварной");
        var username = Api.Token();
        using (var create = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false }))
        {
            Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        }

        using var member = await factory.LoginAsync(username, "member-password-123!");
        using (var favourite = await member.PostAsync(new Uri($"/api/foods/{rice.Id()}/favorite", UriKind.Relative), null))
        {
            Assert.Equal(HttpStatusCode.NoContent, favourite.StatusCode);
        }

        await Api.LogGramsAsync(member, rice.Id(), 150);
        await Api.LogGramsAsync(member, rice.Id(), 150);
        await Api.LogGramsAsync(owner, rice.Id(), 200);
        await using var mcp = await ConnectAsync();

        var result = Json(await mcp.CallToolAsync("search_foods", new Dictionary<string, object?> { ["query"] = word }));

        // The shared token has no user of its own: neither the member's favourite and two uses of
        // rice nor the owner's own use of rice decides the order; the names do (г before р).
        Assert.Equal(
            [$"{word} гречка варёная", $"{word} рис отварной"],
            result.EnumerateArray().Select(f => f.GetProperty("name").GetString()!).ToArray());
    }

    [Fact]
    public async Task SearchFoodsLimitIsAtMost20()
    {
        var word = Api.Token();
        using var http = factory.CreateClient();
        for (var i = 1; i <= 22; i++)
        {
            await Api.CreateFoodAsync(http, $"{word} кефир {i}");
        }

        await using var mcp = await ConnectAsync();

        var all = Json(await mcp.CallToolAsync("search_foods", new Dictionary<string, object?> { ["query"] = word, ["limit"] = 50 }));
        var some = Json(await mcp.CallToolAsync("search_foods", new Dictionary<string, object?> { ["query"] = word, ["limit"] = 3 }));
        var standard = Json(await mcp.CallToolAsync("search_foods", new Dictionary<string, object?> { ["query"] = word }));

        Assert.Equal(20, all.GetArrayLength());
        Assert.Equal(3, some.GetArrayLength());
        Assert.Equal(10, standard.GetArrayLength());
    }

    [Fact]
    public async Task RecentEntriesCoversTheRangeCapsItAt7DaysAndReturnsAmounts()
    {
        var word = Api.Token();
        using var http = factory.CreateClient();
        var kefir = await Api.CreateFoodAsync(http, $"{word} кефир 2,5%");
        var curry = await Api.CreateFoodAsync(http, $"{word} курица карри", b =>
        {
            b["basis"] = "PerPortion";
            b["kcal"] = 520m;
            b["standardPortionGrams"] = 350m;
        });
        await Api.LogGramsAsync(http, kefir.Id(), 250, "2025-03-10");
        await Api.LogGramsAsync(http, kefir.Id(), 200, "2025-03-12");
        using (var portion = await http.PostAsJsonAsync("/api/entries", new
        {
            id = Guid.NewGuid(),
            date = "2025-03-16",
            foodId = curry.Id(),
            newFood = (object?)null,
            grams = (decimal?)null,
            portionFraction = 1.5m,
        }))
        {
            Assert.Equal(HttpStatusCode.Created, portion.StatusCode);
        }

        // Outside every range below.
        await Api.LogGramsAsync(http, kefir.Id(), 300, "2025-03-17");

        var before = await DatabaseState.ReadAsync(factory);
        await using var mcp = await ConnectAsync();

        var week = Json(await mcp.CallToolAsync("recent_entries", new Dictionary<string, object?> { ["from"] = "2025-03-10", ["to"] = "2025-03-16" }));
        Assert.Equal("2025-03-10", week.GetProperty("from").GetString());
        Assert.False(week.GetProperty("capped").GetBoolean());
        var entries = week.GetProperty("entries").EnumerateArray().ToList();
        Assert.Equal(["2025-03-10", "2025-03-12", "2025-03-16"], entries.Select(e => e.GetProperty("date").GetString()));
        Assert.Equal(250m, entries[0].GetProperty("grams").GetDecimal());
        // Empty values are left out of the answer.
        Assert.False(entries[0].TryGetProperty("portionFraction", out _));
        Assert.Equal((await UidAsync(kefir.Id())).ToString(), entries[0].GetProperty("foodUid").GetString());
        Assert.Equal($"{word} кефир 2,5%", entries[0].GetProperty("foodName").GetString());
        Assert.Equal(275m, entries[0].GetProperty("kcal").GetDecimal());
        Assert.EndsWith("Z", entries[0].GetProperty("loggedAt").GetString(), StringComparison.Ordinal);
        Assert.Equal(1.5m, entries[2].GetProperty("portionFraction").GetDecimal());
        Assert.Equal(525m, entries[2].GetProperty("grams").GetDecimal());
        Assert.Equal(780.2m, entries[2].GetProperty("kcal").GetDecimal());

        // Eight days: cut to the seven that end on 'to'.
        var longer = Json(await mcp.CallToolAsync("recent_entries", new Dictionary<string, object?> { ["from"] = "2025-03-08", ["to"] = "2025-03-15" }));
        Assert.True(longer.GetProperty("capped").GetBoolean());
        Assert.Equal("2025-03-09", longer.GetProperty("from").GetString());
        Assert.Equal("2025-03-15", longer.GetProperty("to").GetString());
        Assert.Equal(["2025-03-10", "2025-03-12"], longer.GetProperty("entries").EnumerateArray().Select(e => e.GetProperty("date").GetString()));

        var oneDay = Json(await mcp.CallToolAsync("recent_entries", new Dictionary<string, object?> { ["from"] = "2025-03-12", ["to"] = "2025-03-12" }));
        Assert.Equal(200m, Assert.Single(oneDay.GetProperty("entries").EnumerateArray()).GetProperty("grams").GetDecimal());

        Assert.Equal(before, await DatabaseState.ReadAsync(factory));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BearerHistoryAlwaysBelongsToLegacyOwnerNotBrowserCookie(bool memberCookie)
    {
        using var owner = factory.CreateClient();
        var username = Api.Token();
        using var created = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        using var member = await factory.LoginAsync(username, "member-password-123!");
        var ownerFood = await Api.CreateFoodAsync(owner, "owner-private-" + Api.Token());
        var memberFood = await Api.CreateFoodAsync(member, "member-private-" + Api.Token());
        await Api.LogGramsAsync(owner, ownerFood.Id(), 123, "2026-09-17");
        await Api.LogGramsAsync(member, memberFood.Id(), 456, "2026-09-17");
        await using var mcp = await ConnectAsync(client: memberCookie ? member : factory.CreateAnonymousClient());
        var result = Json(await mcp.CallToolAsync("recent_entries", new Dictionary<string, object?> { ["from"] = "2026-09-17", ["to"] = "2026-09-17" }));
        var names = result.GetProperty("entries").EnumerateArray().Select(e => e.GetProperty("foodName").GetString()).ToList();
        Assert.Contains(ownerFood.GetProperty("name").GetString(), names);
        Assert.DoesNotContain(memberFood.GetProperty("name").GetString(), names);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task BearerRejectsDisabledOrUninitializedOwner(bool uninitialized)
    {
        using var isolated = new McpAppFactory();
        using var client = isolated.CreateAnonymousClient();
        using (var scope = isolated.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
            var owner = await db.Users.SingleAsync(u => u.Id == CalCalc.Server.Data.Entities.AppUser.LegacyOwnerId);
            if (uninitialized) owner.PasswordHash = null;
            else owner.IsEnabled = false;
            await db.SaveChangesAsync();
        }
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", McpAppFactory.Token);
        using var response = await client.GetAsync("/mcp");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Theory]
    [InlineData("2025-03-12", "2025-03-10")]
    [InlineData("12.03.2025", "2025-03-14")]
    public async Task RecentEntriesRejectsABadRange(string from, string to)
    {
        await using var mcp = await ConnectAsync();

        var result = await mcp.CallToolAsync("recent_entries", new Dictionary<string, object?> { ["from"] = from, ["to"] = to });

        Assert.True(result.IsError);
    }
}
