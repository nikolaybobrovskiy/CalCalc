using System.Net;
using Microsoft.AspNetCore.Hosting;

namespace CalCalc.Server.Tests;

/// <summary>Starts the app with a small web root of its own, like a published build.</summary>
public sealed class StaticFilesAppFactory : TestAppFactory
{
    public StaticFilesAppFactory()
    {
        WebRoot = Path.Combine(RootFolder, "wwwroot");
        Directory.CreateDirectory(WebRoot);
        File.WriteAllText(Path.Combine(WebRoot, "index.html"), "<!doctype html><title>CalCalc</title>");
        File.WriteAllText(Path.Combine(WebRoot, "sw.js"), "self.addEventListener('install', () => {});");
    }

    public string WebRoot { get; }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        base.ConfigureWebHost(builder);
        builder.UseWebRoot(WebRoot);
    }
}

public sealed class StaticFilesTests(StaticFilesAppFactory factory) : IClassFixture<StaticFilesAppFactory>
{
    [Fact]
    public async Task ServiceWorkerIsServedAsJavaScript()
    {
        using var client = factory.CreateClient();

        using var response = await client.GetAsync(new Uri("/sw.js", UriKind.Relative));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/javascript", response.Content.Headers.ContentType?.MediaType);
        Assert.Contains("addEventListener", await response.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task FrontEndRouteFallsBackToIndex()
    {
        using var client = factory.CreateClient();

        using var response = await client.GetAsync(new Uri("/day/2026-11-02", UriKind.Relative));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task MissingFileIsNotFound()
    {
        using var client = factory.CreateClient();

        using var response = await client.GetAsync(new Uri("/assets/old-build.js", UriKind.Relative));

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task UnknownApiPathIsNotFound()
    {
        using var client = factory.CreateClient();

        using var response = await client.GetAsync(new Uri("/api/nothing-here", UriKind.Relative));

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }
}
