using System.Globalization;
using System.Net;
using System.Net.Http.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace CalCalc.Server.Tests;

/// <summary>The login cookie lasts 30 days, is persistent and renews only after half its lifetime.</summary>
public sealed class AuthCookieLifetimeTests
{
    private sealed class Clock : TimeProvider
    {
        // Starts at the real time so the HTTP client's own cookie jar (real clock) does not drop the cookie.
        private DateTimeOffset now = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance(TimeSpan by) => now = now.Add(by);
        public DateTimeOffset Now => now;
    }

    private sealed class Factory : TestAppFactory
    {
        public Clock Clock { get; } = new();
        protected override void ConfigureTestServices(IServiceCollection services)
        {
            base.ConfigureTestServices(services);
            services.RemoveAll<TimeProvider>();
            services.AddSingleton<TimeProvider>(Clock);
        }
    }

    private static DateTimeOffset? Expires(HttpResponseMessage response)
    {
        if (!response.Headers.TryGetValues("Set-Cookie", out var values)) return null;
        var cookie = values.Single(v => v.StartsWith("CalCalc.Auth=", StringComparison.Ordinal));
        var part = cookie.Split(';').Select(p => p.Trim()).FirstOrDefault(p => p.StartsWith("expires=", StringComparison.OrdinalIgnoreCase));
        return part is null ? null : DateTimeOffset.Parse(part[8..], CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal);
    }

    private static async Task<HttpResponseMessage> LoginAsync(HttpClient client, string user = "test-owner", string password = "test-owner-password-123!")
    {
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        return await client.PostAsJsonAsync("/api/auth/login", new { username = user, password });
    }

    [Fact]
    public async Task LoginIssuesPersistentCookieExpiringIn30Days()
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        using var login = await LoginAsync(client);
        var expires = Expires(login);
        Assert.NotNull(expires);
        Assert.InRange((expires!.Value - factory.Clock.Now).TotalSeconds, TimeSpan.FromDays(30).TotalSeconds - 2, TimeSpan.FromDays(30).TotalSeconds + 2);
    }

    [Fact]
    public async Task EarlyRequestsDoNotRenewButRequestsAfterHalfLifetimeDo()
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        using var login = await LoginAsync(client);
        factory.Clock.Advance(TimeSpan.FromDays(10));
        using var early = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, early.StatusCode);
        Assert.Null(Expires(early));
        factory.Clock.Advance(TimeSpan.FromDays(6)); // 16 days: past the half-way point
        using var renewing = await client.GetAsync("/api/auth/me");
        Assert.Equal(HttpStatusCode.OK, renewing.StatusCode);
        var renewed = Expires(renewing);
        Assert.NotNull(renewed);
        Assert.InRange((renewed!.Value - factory.Clock.Now).TotalSeconds, TimeSpan.FromDays(30).TotalSeconds - 2, TimeSpan.FromDays(30).TotalSeconds + 2);
        // Without the renewal the original ticket would have expired at day 30.
        factory.Clock.Advance(TimeSpan.FromDays(20)); // day 36
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/auth/me")).StatusCode);
    }

    [Fact]
    public async Task InactiveSessionExpiresAfter30Days()
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        using var login = await LoginAsync(client);
        factory.Clock.Advance(TimeSpan.FromDays(30) + TimeSpan.FromMinutes(1));
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/auth/me")).StatusCode);
    }

    [Theory]
    [InlineData("password")]
    [InlineData("disable")]
    public async Task SecurityChangeRevokesCookieLongBeforeExpiry(string change)
    {
        using var factory = new Factory();
        using var admin = factory.CreateClient();
        using var create = await admin.PostAsJsonAsync("/api/admin/users", new { username = "member-a", password = "member-password-123!", isAdmin = false });
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var id = (await create.Content.ReadFromJsonAsync<System.Text.Json.JsonElement>()).GetProperty("id").GetString();
        using var member = await factory.LoginAsync("member-a", "member-password-123!");
        factory.Clock.Advance(TimeSpan.FromDays(3));
        Assert.Equal(HttpStatusCode.OK, (await member.GetAsync("/api/auth/me")).StatusCode);
        using var update = change == "password"
            ? await admin.PostAsJsonAsync($"/api/admin/users/{id}/password", new { password = "replacement-password-123!" })
            : await admin.PutAsJsonAsync($"/api/admin/users/{id}", new { username = "member-a", isAdmin = false, isEnabled = false });
        Assert.True(update.IsSuccessStatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await member.GetAsync("/api/auth/me")).StatusCode);
    }
}
