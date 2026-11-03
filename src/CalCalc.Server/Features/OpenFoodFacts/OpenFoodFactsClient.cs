using System.Diagnostics.CodeAnalysis;
using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;

namespace CalCalc.Server.Features.OpenFoodFacts;

/// <summary>Why a lookup gave no product. The wire names are in <see cref="OpenFoodFactsFailures"/>.</summary>
public enum OpenFoodFactsFailure
{
    /// <summary>Open Food Facts doesn't know the code (404, <c>status: 0</c>, or no <c>product</c>).</summary>
    NotFound,

    /// <summary>Over CalCalc's own limit, or Open Food Facts answered 429.</summary>
    RateLimited,

    /// <summary>The connection failed (DNS, refused, TLS).</summary>
    Unreachable,

    /// <summary>Any other non-2xx answer.</summary>
    UpstreamError,

    /// <summary>A 2xx answer that isn't a JSON object.</summary>
    InvalidResponse,

    /// <summary>No answer within <see cref="OpenFoodFactsOptions.TimeoutSeconds"/>.</summary>
    Timeout,
}

public static class OpenFoodFactsFailures
{
    public const string NotFound = "not_found";
    public const string RateLimited = "rate_limited";
    public const string Unreachable = "unreachable";
    public const string UpstreamError = "upstream_error";
    public const string InvalidResponse = "invalid_response";
    public const string Timeout = "timeout";

    public static string Category(OpenFoodFactsFailure failure) => failure switch
    {
        OpenFoodFactsFailure.NotFound => NotFound,
        OpenFoodFactsFailure.RateLimited => RateLimited,
        OpenFoodFactsFailure.Unreachable => Unreachable,
        OpenFoodFactsFailure.UpstreamError => UpstreamError,
        OpenFoodFactsFailure.InvalidResponse => InvalidResponse,
        _ => Timeout,
    };
}

/// <summary>The <c>product</c> object of a found product, or the failure.</summary>
public sealed record OpenFoodFactsResult(JsonElement? Product, OpenFoodFactsFailure? Failure)
{
    [MemberNotNullWhen(true, nameof(Product))]
    public bool Succeeded => Product is not null;

    public static OpenFoodFactsResult Found(JsonElement product) => new(product, null);

    public static OpenFoodFactsResult Failed(OpenFoodFactsFailure failure) => new(null, failure);
}

/// <summary>
/// Typed client for the Open Food Facts read API v2 (product by barcode). No key is needed. Each
/// call sends a descriptive <c>User-Agent</c> and has its own timeout; there is no retry. The
/// <see cref="HttpClient"/> has no timeout of its own.
/// </summary>
public sealed class OpenFoodFactsClient(HttpClient http, OpenFoodFactsOptions options)
{
    /// <summary>The fields asked for. <c>quantity</c> is needed, or v2 leaves out <c>product_quantity_unit</c>.</summary>
    public const string Fields =
        "code,product_name,product_name_ru,product_name_en,generic_name,brands,nutriments,quantity,product_quantity_unit";

    /// <summary><c>CalCalc/&lt;version&gt; (&lt;contact&gt;)</c>, or <c>(personal food log)</c> without a contact.</summary>
    public string UserAgent { get; } = BuildUserAgent(options);

    /// <summary>
    /// Asks for one product. <paramref name="code"/> must already be a normalised barcode (only
    /// digits), so nothing else reaches the URL.
    /// </summary>
    public async Task<OpenFoodFactsResult> GetProductAsync(string code, CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(code);
        if (!code.All(char.IsAsciiDigit))
        {
            throw new ArgumentException("The code must be digits only.", nameof(code));
        }

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(options.TimeoutSeconds));

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, ProductUri(code));
            request.Headers.TryAddWithoutValidation("User-Agent", UserAgent);
            request.Headers.Accept.ParseAdd("application/json");

            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);

            if (response.StatusCode == HttpStatusCode.NotFound)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.NotFound);
            }

            if (response.StatusCode == HttpStatusCode.TooManyRequests)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.RateLimited);
            }

            if (!response.IsSuccessStatusCode)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.UpstreamError);
            }

            JsonElement body;
            try
            {
                body = await response.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
            }
            catch (Exception ex) when (ex is JsonException or NotSupportedException)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.InvalidResponse);
            }

            if (body.ValueKind != JsonValueKind.Object)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.InvalidResponse);
            }

            // v2: status 1 = found, 0 = not found.
            if (body.TryGetProperty("status", out var status) && status.ValueKind == JsonValueKind.Number
                && status.TryGetInt32(out var statusValue) && statusValue == 0)
            {
                return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.NotFound);
            }

            return body.TryGetProperty("product", out var product) && product.ValueKind == JsonValueKind.Object
                ? OpenFoodFactsResult.Found(product.Clone())
                : OpenFoodFactsResult.Failed(OpenFoodFactsFailure.NotFound);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.Timeout);
        }
        // IOException: the connection broke while the answer was being read.
        catch (Exception ex) when (ex is HttpRequestException or IOException)
        {
            return OpenFoodFactsResult.Failed(OpenFoodFactsFailure.Unreachable);
        }
    }

    private Uri ProductUri(string code)
    {
        var baseText = options.BaseUri!.ToString().TrimEnd('/');
        return new Uri($"{baseText}/api/v2/product/{code}?fields={Fields}", UriKind.Absolute);
    }

    private static string BuildUserAgent(OpenFoodFactsOptions options)
    {
        var contact = options.HasContact ? Clean(options.ContactEmail!) : "";
        return $"CalCalc/{AppVersion()} ({(contact.Length > 0 ? contact : "personal food log")})";
    }

    /// <summary>The informational version of the app without a build suffix (<c>+commit</c>).</summary>
    public static string AppVersion()
    {
        var version = typeof(OpenFoodFactsClient).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            ?? typeof(OpenFoodFactsClient).Assembly.GetName().Version?.ToString()
            ?? "1.0.0";
        var plus = version.IndexOf('+', StringComparison.Ordinal);
        return plus >= 0 ? version[..plus] : version;
    }

    /// <summary>Keeps the contact on one line and inside the brackets of the header comment.</summary>
    private static string Clean(string text)
    {
        var builder = new StringBuilder(text.Length);
        foreach (var c in text.Trim())
        {
            if (c >= ' ' && c < 0x7F && c is not ('(' or ')' or '\\'))
            {
                builder.Append(c);
            }
        }

        return builder.ToString().Trim();
    }
}
