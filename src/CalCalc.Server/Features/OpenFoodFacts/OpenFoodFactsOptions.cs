namespace CalCalc.Server.Features.OpenFoodFacts;

/// <summary>
/// The <c>OpenFoodFacts</c> configuration section. The lookup is on unless <see cref="Enabled"/> is
/// false, <see cref="BaseUrl"/> is not an absolute http(s) URL or <see cref="TimeoutSeconds"/> is not
/// above zero.
/// </summary>
public sealed class OpenFoodFactsOptions
{
    public const string SectionName = "OpenFoodFacts";

    public const string DefaultBaseUrl = "https://world.openfoodfacts.org";

    /// <summary>Set to false to turn the lookup off.</summary>
    public bool Enabled { get; init; } = true;

    public string? BaseUrl { get; init; } = DefaultBaseUrl;

    /// <summary>
    /// Contact sent in the <c>User-Agent</c>, as Open Food Facts asks. Empty in the repository; set it
    /// in user secrets or the environment. Never logged.
    /// </summary>
    public string? ContactEmail { get; init; } = "";

    public int TimeoutSeconds { get; init; } = 8;

    /// <summary>The settings allow lookups (see the class summary).</summary>
    public bool IsOn => Enabled && Problem is null;

    /// <summary>The base URL as an absolute http(s) URI, or null when it is not usable.</summary>
    public Uri? BaseUri =>
        Uri.TryCreate(BaseUrl?.Trim(), UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
            ? uri
            : null;

    /// <summary>
    /// Why settings that are turned on can't be used, for the startup warning; null when they are
    /// usable. Names settings only, never their values.
    /// </summary>
    public string? Problem =>
        BaseUri is null ? "OpenFoodFacts:BaseUrl is not an absolute http(s) URL."
        : TimeoutSeconds <= 0 ? "OpenFoodFacts:TimeoutSeconds must be greater than zero."
        : null;

    public bool HasContact => !string.IsNullOrWhiteSpace(ContactEmail);

    public static OpenFoodFactsOptions FromConfiguration(IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        return configuration.GetSection(SectionName).Get<OpenFoodFactsOptions>() ?? new OpenFoodFactsOptions();
    }
}

/// <summary>
/// Logs warnings at startup: settings that turn the lookup off, and a missing contact (Open Food
/// Facts asks for one in the <c>User-Agent</c> and may block requests without it).
/// </summary>
public sealed partial class OpenFoodFactsStartupCheck(OpenFoodFactsOptions options, ILogger<OpenFoodFactsStartupCheck> logger) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (!options.Enabled)
        {
            return Task.CompletedTask;
        }

        if (options.Problem is { } problem)
        {
            LogNotUsable(logger, problem);
        }
        else if (!options.HasContact)
        {
            LogNoContact(logger);
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Problem} The Open Food Facts lookup stays off.")]
    private static partial void LogNotUsable(ILogger logger, string problem);

    [LoggerMessage(Level = LogLevel.Warning, Message =
        "OpenFoodFacts:ContactEmail is not set. Open Food Facts asks for a contact in the User-Agent and may block requests without one; set it in user secrets or the environment.")]
    private static partial void LogNoContact(ILogger logger);
}
