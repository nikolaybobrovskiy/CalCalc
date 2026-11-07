using System.Net;
using System.Net.Http.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace CalCalc.Server.Tests;

public sealed class LoginSecurityTests
{
    private sealed class Clock : TimeProvider
    {
        private DateTimeOffset now = new(2026, 11, 6, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance() => now = now.AddMinutes(6);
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

    [Theory]
    [InlineData("test-owner")]
    [InlineData("nonexistent-user")]
    public async Task AccountAttemptsAreBoundedWithoutEnumeratingUsersAndExpire(string username)
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        for (var i = 0; i < 5; i++)
            Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/api/auth/login", new { username, password = "incorrect-password-123!" })).StatusCode);
        using var limited = await client.PostAsJsonAsync("/api/auth/login", new { username = username.ToUpperInvariant(), password = "test-owner-password-123!" });
        Assert.Equal(HttpStatusCode.TooManyRequests, limited.StatusCode);
        Assert.NotNull(limited.Headers.RetryAfter);
        factory.Clock.Advance();
        using var retry = await client.PostAsJsonAsync("/api/auth/login", new { username, password = "test-owner-password-123!" });
        Assert.Equal(username == "test-owner" ? HttpStatusCode.OK : HttpStatusCode.Unauthorized, retry.StatusCode);
    }

    [Fact]
    public async Task RotatingUnknownUsernamesStillHitsAddressLimit()
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        for (var i = 0; i < 20; i++)
            Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/api/auth/login", new { username = Api.Token(), password = "incorrect-password-123!" })).StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, (await client.PostAsJsonAsync("/api/auth/login", new { username = "test-owner", password = "test-owner-password-123!" })).StatusCode);
        factory.Clock.Advance();
        Assert.Equal(HttpStatusCode.OK, (await client.PostAsJsonAsync("/api/auth/login", new { username = "test-owner", password = "test-owner-password-123!" })).StatusCode);
    }

    [Fact]
    public async Task ParallelAttemptsCannotBypassAccountLimit()
    {
        using var factory = new Factory();
        using var client = factory.CreateAnonymousClient();
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        var responses = await Task.WhenAll(Enumerable.Range(0, 12).Select(_ => client.PostAsJsonAsync("/api/auth/login", new { username = "missing-user", password = "incorrect-password-123!" })));
        try
        {
            Assert.Equal(5, responses.Count(r => r.StatusCode == HttpStatusCode.Unauthorized));
            Assert.Equal(7, responses.Count(r => r.StatusCode == HttpStatusCode.TooManyRequests));
        }
        finally { foreach (var response in responses) response.Dispose(); }
    }
}
