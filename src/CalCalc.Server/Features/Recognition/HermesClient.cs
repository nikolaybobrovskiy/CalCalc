using System.Diagnostics.CodeAnalysis;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace CalCalc.Server.Features.Recognition;

/// <summary>Why a Hermes call did not give an answer. The wire names are in <see cref="HermesFailures"/>.</summary>
public enum HermesFailure
{
    /// <summary>No answer within <see cref="HermesOptions.TimeoutSeconds"/>.</summary>
    Timeout,

    /// <summary>The connection failed (Hermes not running, wrong host or port, TLS error).</summary>
    Unreachable,

    /// <summary>Hermes answered with a non-2xx status.</summary>
    UpstreamError,

    /// <summary>Hermes answered, but not with a complete answer.</summary>
    InvalidResponse,
}

public static class HermesFailures
{
    public const string Timeout = "timeout";
    public const string Unreachable = "unreachable";
    public const string UpstreamError = "upstream_error";
    public const string InvalidResponse = "invalid_response";

    public static string Category(HermesFailure failure) => failure switch
    {
        HermesFailure.Timeout => Timeout,
        HermesFailure.Unreachable => Unreachable,
        HermesFailure.UpstreamError => UpstreamError,
        _ => InvalidResponse,
    };
}

/// <summary>The answer text of a successful call, or the failure.</summary>
public sealed record HermesResult(string? Content, HermesFailure? Failure)
{
    [MemberNotNullWhen(true, nameof(Content))]
    public bool Succeeded => Content is not null;

    public static HermesResult Success(string content) => new(content, null);

    public static HermesResult Failed(HermesFailure failure) => new(null, failure);
}

/// <summary>Result of the <c>/v1/models</c> check: <c>ok</c>, <c>unauthorized</c>, <c>upstream_error</c>, <c>unreachable</c> or <c>timeout</c>.</summary>
public sealed record HermesHealth(string Status, int? HttpStatus);

/// <summary>
/// Typed client for the Hermes API server (OpenAI-compatible chat completions). It sends the
/// configured <c>provider</c> and <c>model</c> explicitly and no <c>temperature</c> or
/// <c>response_format</c>, which Hermes ignores. The <see cref="HttpClient"/> has no timeout
/// of its own; each call sets one.
/// </summary>
public sealed partial class HermesClient(HttpClient http, HermesOptions options, ILogger<HermesClient> logger)
{
    public static readonly TimeSpan HealthTimeout = TimeSpan.FromSeconds(3);

    private static readonly JsonSerializerOptions OmitNulls = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    /// <summary>
    /// Sends the image and returns the raw answer text. Success needs HTTP 200,
    /// <c>choices[0].finish_reason == "stop"</c>, non-empty <c>choices[0].message.content</c>
    /// and no failure flag in the <c>hermes</c> object. The timeout only limits how long
    /// CalCalc waits; the run in Hermes may go on until its own limits end it.
    /// </summary>
    public async Task<HermesResult> RecognizeAsync(byte[] image, string contentType, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(image);
        ArgumentException.ThrowIfNullOrWhiteSpace(contentType);

        object[] messages =
        [
            new { role = "system", content = RecognitionPrompt.System },
            new
            {
                role = "user",
                content = new object[]
                {
                    new { type = "text", text = RecognitionPrompt.User },
                    new { type = "image_url", image_url = new { url = $"data:{contentType};base64,{Convert.ToBase64String(image)}" } },
                },
            },
        ];
        return await CompleteAsync(messages, options.TimeoutSeconds, cancellationToken);
    }

    /// <summary>
    /// Asks for typical nutrition values of a food described by text only (design item 75).
    /// <paramref name="userText"/> is the whole user message; the system message is
    /// <see cref="EstimatePrompt.System"/>. Success and failure work as in <see cref="RecognizeAsync"/>.
    /// </summary>
    public async Task<HermesResult> EstimateAsync(string userText, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(userText);

        object[] messages =
        [
            new { role = "system", content = EstimatePrompt.System },
            new { role = "user", content = userText },
        ];
        return await CompleteAsync(messages, options.TimeoutSeconds, cancellationToken);
    }

    /// <summary>
    /// Turns the spoken text of a voice entry into entry items (design item 77). The system message
    /// is <see cref="EntryTextPrompt.System"/>; <paramref name="userText"/> is the whole user
    /// message. Hermes finds the foods with the CalCalc MCP tools, so the wait is
    /// <see cref="HermesOptions.EntryTextTimeoutSeconds"/>. Success and failure work as in
    /// <see cref="RecognizeAsync"/>.
    /// </summary>
    public async Task<HermesResult> EntryTextAsync(string userText, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(userText);

        object[] messages =
        [
            new { role = "system", content = EntryTextPrompt.System },
            new { role = "user", content = userText },
        ];
        return await CompleteAsync(messages, options.EntryTextTimeoutSeconds, cancellationToken);
    }

    /// <summary>Sends one chat completion with the configured provider, model and effort; waits at most <paramref name="timeoutSeconds"/>.</summary>
    private async Task<HermesResult> CompleteAsync(object[] messages, int timeoutSeconds, CancellationToken cancellationToken)
    {
        var body = new
        {
            provider = options.Provider,
            model = options.Model,
            model_options = string.IsNullOrWhiteSpace(options.ReasoningEffort)
                ? null
                : new { reasoning_effort = options.ReasoningEffort.Trim() },
            messages,
        };

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, Endpoint("v1/chat/completions"))
            {
                Content = JsonContent.Create(body, options: OmitNulls),
            };
            Authorize(request);

            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);

            if (!response.IsSuccessStatusCode)
            {
                if (response.StatusCode == HttpStatusCode.Unauthorized)
                {
                    LogAuthenticationFailed(logger);
                }

                return HermesResult.Failed(HermesFailure.UpstreamError);
            }

            if (response.StatusCode != HttpStatusCode.OK)
            {
                return HermesResult.Failed(HermesFailure.InvalidResponse);
            }

            var text = await response.Content.ReadAsStringAsync(timeout.Token);
            var content = CompleteAnswer(text);
            return content is null ? HermesResult.Failed(HermesFailure.InvalidResponse) : HermesResult.Success(content);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return HermesResult.Failed(HermesFailure.Timeout);
        }
        catch (HttpRequestException)
        {
            return HermesResult.Failed(HermesFailure.Unreachable);
        }
    }

    /// <summary>Calls <c>GET /v1/models</c> with the key and a 3 s timeout: checks reachability and the key.</summary>
    public async Task<HermesHealth> CheckHealthAsync(CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(HealthTimeout);

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, Endpoint("v1/models"));
            Authorize(request);
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);

            var status = response.StatusCode switch
            {
                HttpStatusCode.OK => "ok",
                HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => "unauthorized",
                _ => HermesFailures.UpstreamError,
            };
            return new HermesHealth(status, (int)response.StatusCode);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new HermesHealth(HermesFailures.Timeout, null);
        }
        catch (HttpRequestException)
        {
            return new HermesHealth(HermesFailures.Unreachable, null);
        }
    }

    /// <summary>
    /// The answer text when the body is a complete chat completion, otherwise null.
    /// A failed, partial or unfinished run is flagged in the <c>hermes</c> extension object.
    /// </summary>
    public static string? CompleteAnswer(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            if (root.TryGetProperty("hermes", out var hermes) && hermes.ValueKind == JsonValueKind.Object
                && (IsTrue(hermes, "failed") || IsTrue(hermes, "partial") || IsFalse(hermes, "completed")))
            {
                return null;
            }

            if (!root.TryGetProperty("choices", out var choices) || choices.ValueKind != JsonValueKind.Array
                || choices.GetArrayLength() == 0)
            {
                return null;
            }

            var choice = choices[0];
            if (choice.ValueKind != JsonValueKind.Object
                || !choice.TryGetProperty("finish_reason", out var finish) || finish.ValueKind != JsonValueKind.String
                || finish.GetString() != "stop"
                || !choice.TryGetProperty("message", out var message) || message.ValueKind != JsonValueKind.Object
                || !message.TryGetProperty("content", out var content) || content.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var text = content.GetString();
            return string.IsNullOrWhiteSpace(text) ? null : text;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool IsTrue(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.True;

    private static bool IsFalse(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.False;

    /// <summary>A path under the base URL; a base URL with a path keeps it.</summary>
    private Uri Endpoint(string path)
    {
        var baseUri = options.BaseUri ?? throw new InvalidOperationException("Hermes is not configured.");
        var text = baseUri.ToString();
        return new Uri(new Uri(text.EndsWith('/') ? text : text + "/"), path);
    }

    private void Authorize(HttpRequestMessage request) =>
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", options.ApiKey);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Hermes rejected the API key (401): check Hermes:ApiKey")]
    private static partial void LogAuthenticationFailed(ILogger logger);
}
