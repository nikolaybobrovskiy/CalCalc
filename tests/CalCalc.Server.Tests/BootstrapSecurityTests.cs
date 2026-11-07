using System.Net;
using System.Net.Http.Json;
using CalCalc.Server.Data;
using Microsoft.AspNetCore.Hosting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

public sealed class BootstrapSecurityTests
{
    [Theory]
    [InlineData("")]
    [InlineData("too-short")]
    public async Task MissingOrInvalidBootstrapLeavesOwnerWithoutUsableLogin(string password)
    {
        using var factory = new TestAppFactory();
        await using var app = factory.WithWebHostBuilder(builder => builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Auth:BootstrapUsername"] = "bootstrap-admin",
                ["Auth:BootstrapPassword"] = password,
                ["Mcp:Token"] = McpAppFactory.Token,
            })));
        using var client = app.CreateClient();
        client.DefaultRequestHeaders.Add("X-CalCalc-Request", "1");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/api/auth/login", new { username = "bootstrap-admin", password = "test-owner-password-123!" })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/days/2026-11-01")).StatusCode);
        client.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", McpAppFactory.Token);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/mcp")).StatusCode);
        using var scope = app.Services.CreateScope();
        Assert.Null((await scope.ServiceProvider.GetRequiredService<CalCalcDbContext>().Users.SingleAsync()).PasswordHash);
    }

    [Fact]
    public async Task BootstrapSettingsCannotReplaceInitializedCredentials()
    {
        using var factory = new TestAppFactory();
        using var initial = factory.CreateClient();
        await using var app = factory.WithWebHostBuilder(builder => builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Auth:BootstrapUsername"] = "replacement-admin",
                ["Auth:BootstrapPassword"] = "replacement-password-123!",
            })));
        using var client = await TestAppFactory.AuthenticateAsync(app.CreateClient());
        var user = await Api.GetJsonAsync(client, "/api/auth/me");
        Assert.Equal("test-owner", user.GetProperty("username").GetString());
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.PostAsJsonAsync("/api/auth/login", new { username = "replacement-admin", password = "replacement-password-123!" })).StatusCode);
    }
}
