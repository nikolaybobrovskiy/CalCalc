using System.Net;
using System.Text;
using Microsoft.AspNetCore.Http;

namespace CalCalc.Server.Tests;

public sealed class ForwardedSecurityTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private sealed class BodyDetection : Microsoft.AspNetCore.Http.Features.IHttpRequestBodyDetectionFeature
    {
        public bool CanHaveBody => true;
    }
    [Theory]
    [InlineData("127.0.0.1", "https://calcalc.example", 200, true)]
    [InlineData("::1", "https://calcalc.example", 200, true)]
    [InlineData("203.0.113.12", "https://calcalc.example", 403, false)]
    [InlineData("127.0.0.1", "https://evil.example", 403, false)]
    [InlineData("203.0.113.12", "http://calcalc.example", 200, false)]
    public async Task ForwardedHttpsOnlyFromTrustedLoopbackControlsOriginAndSecureCookie(string proxy, string origin, int status, bool secure)
    {
        var json = Encoding.UTF8.GetBytes("""{"username":"test-owner","password":"test-owner-password-123!"}""");
        using var body = new MemoryStream(json);
        var result = await factory.Server.SendAsync(context =>
        {
            context.Features.Set<Microsoft.AspNetCore.Http.Features.IHttpRequestBodyDetectionFeature>(new BodyDetection());
            context.Connection.RemoteIpAddress = IPAddress.Parse(proxy);
            context.Request.Scheme = "http";
            context.Request.Host = new HostString("calcalc.example");
            context.Request.Path = "/api/auth/login";
            context.Request.Method = "POST";
            context.Request.Headers.Origin = origin;
            context.Request.Headers["X-Forwarded-Proto"] = "https";
            context.Request.Headers["X-Forwarded-Host"] = "evil.example";
            context.Request.Headers["X-CalCalc-Request"] = "1";
            context.Request.ContentType = "application/json";
            context.Request.ContentLength = json.Length;
            context.Request.Body = body;
        });
        Assert.Equal(status, result.Response.StatusCode);
        if (status == 200)
        {
            var cookie = Assert.Single(result.Response.Headers.SetCookie);
            Assert.Equal(secure, cookie!.Contains("; secure", StringComparison.OrdinalIgnoreCase));
        }
    }
}
