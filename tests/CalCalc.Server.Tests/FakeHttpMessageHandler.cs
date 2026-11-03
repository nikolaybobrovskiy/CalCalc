using System.Collections.Concurrent;
using System.Net;
using System.Text;

namespace CalCalc.Server.Tests;

/// <summary>
/// Stands in for the Hermes server or Open Food Facts: answers each request with the next scripted
/// reply and records what was sent. No test talks to a real Hermes server or to Open Food Facts. It
/// keeps no resources, so it still works if the client factory disposes its handler chain.
/// </summary>
public sealed class FakeHttpMessageHandler : HttpMessageHandler
{
    private readonly ConcurrentQueue<Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>>> _replies = new();

    /// <summary>Requests received, with the body read as text.</summary>
    public ConcurrentQueue<RecordedRequest> Requests { get; } = new();

    public void Reset()
    {
        _replies.Clear();
        Requests.Clear();
    }

    public void Enqueue(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> reply) => _replies.Enqueue(reply);

    public void EnqueueJson(HttpStatusCode status, string json) =>
        Enqueue((_, _) => Task.FromResult(new HttpResponseMessage(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        }));

    /// <summary>A chat completion whose answer is <paramref name="content"/>.</summary>
    public void EnqueueAnswer(string? content, string finishReason = "stop", string? hermesExtras = null) =>
        EnqueueJson(HttpStatusCode.OK, ChatCompletion(content, finishReason, hermesExtras));

    /// <summary>Waits <paramref name="delay"/> (stops early when the caller gives up), then answers.</summary>
    public void EnqueueDelayed(TimeSpan delay, string content) =>
        Enqueue(async (_, cancellationToken) =>
        {
            await Task.Delay(delay, cancellationToken);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(ChatCompletion(content, "stop", null), Encoding.UTF8, "application/json"),
            };
        });

    public static string ChatCompletion(string? content, string finishReason, string? hermesExtras)
    {
        var contentJson = content is null ? "null" : System.Text.Json.JsonSerializer.Serialize(content);
        var extras = hermesExtras is null ? "" : $", \"hermes\": {hermesExtras}";
        return $$"""
            {"id":"chatcmpl-1","object":"chat.completion","created":1793700000,"model":"test-model",
             "choices":[{"index":0,"message":{"role":"assistant","content":{{contentJson}}},"finish_reason":"{{finishReason}}"}],
             "usage":{"prompt_tokens":10,"completion_tokens":10,"total_tokens":20}{{extras}}}
            """;
    }

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken);
        Requests.Enqueue(new RecordedRequest(
            request.Method,
            request.RequestUri,
            request.Headers.Authorization?.ToString(),
            body,
            request.Headers.TryGetValues("User-Agent", out var agents) ? string.Join(" ", agents) : null,
            request.Headers.Accept.ToString()));

        if (!_replies.TryDequeue(out var reply))
        {
            return new HttpResponseMessage(HttpStatusCode.InternalServerError)
            {
                Content = new StringContent("{\"error\":\"no scripted reply\"}", Encoding.UTF8, "application/json"),
            };
        }

        return await reply(request, cancellationToken);
    }
}

public sealed record RecordedRequest(HttpMethod Method, Uri? Uri, string? Authorization, string Body, string? UserAgent, string Accept);
