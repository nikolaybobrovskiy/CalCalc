using System.Net;
using System.Net.Http.Json;
using System.Text.Json;

namespace CalCalc.Server.Tests;

public class AuthTests : IClassFixture<TestAppFactory>
{
    private readonly TestAppFactory factory;
    public AuthTests(TestAppFactory factory) => this.factory = factory;

    [Fact]
    public async Task BootstrapOwnerCanLoginWithStrictCookieAndLogout()
    {
        using var client = factory.CreateAnonymousClient();
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        using var login = await client.PostAsJsonAsync("/api/auth/login", new { username = "test-owner", password = "test-owner-password-123!" });
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        var user = await login.Content.ReadFromJsonAsync<JsonElement>();
        Assert.True(user.GetProperty("isLegacyOwner").GetBoolean());
        Assert.True(user.GetProperty("isAdmin").GetBoolean());
        Assert.False(user.TryGetProperty("passwordHash", out _));
        var cookie = Assert.Single(login.Headers.GetValues("Set-Cookie"));
        Assert.Contains("httponly", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", cookie, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/auth/me")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsync("/api/auth/logout", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/auth/me")).StatusCode);
    }

    [Fact]
    public async Task UnsafeRequestsRequireCsrfHeaderAndMatchingUser()
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Remove("X-CalCalc-Request");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsync("/api/auth/logout", null)).StatusCode);
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        client.DefaultRequestHeaders.Remove("X-CalCalc-User");
        using var missing = await client.GetAsync("/api/foods");
        Assert.Equal(HttpStatusCode.Conflict, missing.StatusCode);
        Assert.Equal("user_changed", (await missing.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("category").GetString());
        client.DefaultRequestHeaders.Add("X-CalCalc-User", Guid.NewGuid().ToString());
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("/api/sync/push", new { ops = Array.Empty<object>() })).StatusCode);
    }

    [Theory]
    [InlineData("Origin", "https://evil.example")]
    [InlineData("Sec-Fetch-Site", "cross-site")]
    public async Task CrossOriginRequestsAreRejected(string header, string value)
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Add(header, value);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsync("/api/auth/logout", null)).StatusCode);
    }

    [Fact]
    public async Task AdminCanCreateListUpdateAndResetPassword()
    {
        using var admin = factory.CreateClient();
        var username = Api.Token();
        using var create = await admin.PostAsJsonAsync("/api/admin/users", new { username, password = "user-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var user = await create.Content.ReadFromJsonAsync<JsonElement>();
        var id = user.GetProperty("id").GetString();
        Assert.True(user.GetProperty("isEnabled").GetBoolean());
        using var member = await factory.LoginAsync(username.ToUpperInvariant(), "user-password-123!");
        Assert.Equal(HttpStatusCode.Forbidden, (await member.GetAsync("/api/admin/users")).StatusCode);
        using var list = await admin.GetAsync("/api/admin/users");
        Assert.Contains(username, await list.Content.ReadAsStringAsync(), StringComparison.Ordinal);
        Assert.DoesNotContain("passwordHash", await list.Content.ReadAsStringAsync(), StringComparison.OrdinalIgnoreCase);
        Assert.Equal(HttpStatusCode.OK, (await admin.PutAsJsonAsync($"/api/admin/users/{id}", new { username, isAdmin = true, isEnabled = true })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await member.GetAsync("/api/auth/me")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await admin.PostAsJsonAsync($"/api/admin/users/{id}/password", new { password = "updated-password-123!" })).StatusCode);
        using var updated = await factory.LoginAsync(username, "updated-password-123!");
        Assert.Equal(HttpStatusCode.OK, (await updated.GetAsync("/api/admin/users")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await admin.PutAsJsonAsync($"/api/admin/users/{id}", new { username, isAdmin = false, isEnabled = false })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await updated.GetAsync("/api/auth/me")).StatusCode);
    }

    [Fact]
    public async Task LastEnabledAdminCannotBeDisabledOrDemoted()
    {
        using var isolated = new TestAppFactory();
        using var admin = isolated.CreateClient();
        var owner = await Api.GetJsonAsync(admin, "/api/auth/me");
        var id = owner.GetProperty("id").GetString();
        foreach (var state in new[] { (Admin: false, Enabled: true), (Admin: true, Enabled: false) })
        {
            using var response = await admin.PutAsJsonAsync($"/api/admin/users/{id}", new { username = "test-owner", isAdmin = state.Admin, isEnabled = state.Enabled });
            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        }
        Assert.True((await Api.GetJsonAsync(admin, "/api/auth/me")).GetProperty("isAdmin").GetBoolean());
    }

    [Theory]
    [InlineData(11)]
    [InlineData(129)]
    public async Task AdminRejectsInvalidPasswords(int length)
    {
        using var admin = factory.CreateClient();
        using var response = await admin.PostAsJsonAsync("/api/admin/users", new { username = Api.Token(), password = new string('x', length), isAdmin = false });
        Assert.Contains("password", await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task FactoryOptionsClientsAreAuthenticated()
    {
        using var client = factory.CreateClient(new Microsoft.AspNetCore.Mvc.Testing.WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/foods")).StatusCode);
    }

    [Theory]
    [InlineData("password")]
    [InlineData("disable")]
    [InlineData("role")]
    [InlineData("rename")]
    public async Task EverySecurityChangeRevokesExistingCookie(string change)
    {
        using var admin = factory.CreateClient();
        var username = Api.Token();
        using var create = await admin.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var id = (await create.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        using var member = await factory.LoginAsync(username, "member-password-123!");
        using var update = change == "password"
            ? await admin.PostAsJsonAsync($"/api/admin/users/{id}/password", new { password = "replacement-password-123!" })
            : await admin.PutAsJsonAsync($"/api/admin/users/{id}", new { username = change == "rename" ? Api.Token() : username, isAdmin = change == "role", isEnabled = change != "disable" });
        Assert.True(update.IsSuccessStatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await member.GetAsync("/api/auth/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await member.GetAsync("/api/days/2026-11-01")).StatusCode);
    }

    [Fact]
    public async Task ConcurrentAdminsCannotBothRemoveLastAdmin()
    {
        using var isolated = new TestAppFactory();
        using var owner = isolated.CreateClient();
        var ownerId = (await Api.GetJsonAsync(owner, "/api/auth/me")).GetProperty("id").GetString();
        var username = Api.Token();
        using var create = await owner.PostAsJsonAsync("/api/admin/users", new { username, password = "member-password-123!", isAdmin = true });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var memberId = (await create.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("id").GetString();
        using var member = await isolated.LoginAsync(username, "member-password-123!");
        var updates = await Task.WhenAll(
            owner.PutAsJsonAsync($"/api/admin/users/{ownerId}", new { username = "test-owner", isAdmin = false, isEnabled = true }),
            member.PutAsJsonAsync($"/api/admin/users/{memberId}", new { username, isAdmin = false, isEnabled = true }));
        try
        {
            Assert.Single(updates, r => r.StatusCode == HttpStatusCode.OK);
            Assert.Single(updates, r => r.StatusCode == HttpStatusCode.Conflict);
        }
        finally { foreach (var response in updates) response.Dispose(); }
    }

    [Theory]
    [InlineData(0)]
    [InlineData(65)]
    public async Task InvalidUsernamesCannotBeCreated(int length)
    {
        using var admin = factory.CreateClient();
        using var response = await admin.PostAsJsonAsync("/api/admin/users", new { username = new string('x', length), password = "member-password-123!", isAdmin = false });
        Assert.Contains("username", await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task UsernameUniquenessIsCaseInsensitive()
    {
        using var admin = factory.CreateClient();
        using var response = await admin.PostAsJsonAsync("/api/admin/users", new { username = "TEST-OWNER", password = "member-password-123!", isAdmin = false });
        Assert.Contains("username", await Api.ErrorKeysAsync(response));
    }

    [Fact]
    public async Task AnonymousDataRequiresAuthentication()
    {
        using var client = factory.CreateAnonymousClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/foods")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/auth/me")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/health/hermes")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/health")).StatusCode);
        Assert.Empty(factory.Hermes.Requests);
    }
}
