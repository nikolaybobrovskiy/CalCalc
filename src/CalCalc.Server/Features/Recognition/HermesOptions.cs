namespace CalCalc.Server.Features.Recognition;

/// <summary>
/// The <c>Hermes</c> configuration section. Label recognition is on only when
/// <see cref="BaseUrl"/>, <see cref="ApiKey"/>, <see cref="Provider"/> and <see cref="Model"/>
/// are all set and <see cref="BaseUrl"/> is an absolute http(s) URL.
/// </summary>
public sealed class HermesOptions
{
    public const string SectionName = "Hermes";

    public string? BaseUrl { get; init; }

    /// <summary>Sent as a Bearer token. Never logged.</summary>
    public string? ApiKey { get; init; }

    public string? Provider { get; init; }

    public string? Model { get; init; }

    /// <summary>
    /// Optional reasoning effort for the call (for example <c>medium</c>), sent as
    /// <c>model_options.reasoning_effort</c>. When empty, Hermes uses its own default.
    /// </summary>
    public string? ReasoningEffort { get; init; }

    /// <summary>How long CalCalc waits for an answer. It does not stop the run in Hermes.</summary>
    public int TimeoutSeconds { get; init; } = 60;

    /// <summary>
    /// How long CalCalc waits for a voice entry answer (design item 77). Longer than
    /// <see cref="TimeoutSeconds"/>, because Hermes calls the CalCalc tools in several model steps.
    /// </summary>
    public int EntryTextTimeoutSeconds { get; init; } = 120;

    public int MaxImageBytes { get; init; } = 2_000_000;

    /// <summary>All four settings are present and the base URL is usable.</summary>
    public bool Enabled => Problem is null && BaseUri is not null;

    /// <summary>The base URL as an absolute http(s) URI, or null when it is missing or not usable.</summary>
    public Uri? BaseUri =>
        Uri.TryCreate(BaseUrl?.Trim(), UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
            ? uri
            : null;

    /// <summary>
    /// Why the settings can't be used, for the startup warning; null when they are complete or
    /// when none of them is set (the feature is simply not configured). The text names
    /// settings only, never their values.
    /// </summary>
    public string? Problem
    {
        get
        {
            var missing = new List<string>();
            if (string.IsNullOrWhiteSpace(BaseUrl))
            {
                missing.Add(nameof(BaseUrl));
            }

            if (string.IsNullOrWhiteSpace(ApiKey))
            {
                missing.Add(nameof(ApiKey));
            }

            if (string.IsNullOrWhiteSpace(Provider))
            {
                missing.Add(nameof(Provider));
            }

            if (string.IsNullOrWhiteSpace(Model))
            {
                missing.Add(nameof(Model));
            }

            if (missing.Count == 4)
            {
                return null;
            }

            if (missing.Count > 0)
            {
                return "Hermes settings are only partly filled; missing: " + string.Join(", ", missing) + ".";
            }

            if (BaseUri is null)
            {
                return "Hermes:BaseUrl is not an absolute http(s) URL.";
            }

            if (TimeoutSeconds <= 0 || EntryTextTimeoutSeconds <= 0 || MaxImageBytes <= 0)
            {
                return "Hermes:TimeoutSeconds, Hermes:EntryTextTimeoutSeconds and Hermes:MaxImageBytes must be greater than zero.";
            }

            return null;
        }
    }

    public static HermesOptions FromConfiguration(IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        return configuration.GetSection(SectionName).Get<HermesOptions>() ?? new HermesOptions();
    }
}

/// <summary>Logs a warning at startup when the Hermes settings are present but not usable.</summary>
public sealed partial class HermesStartupCheck(HermesOptions options, ILogger<HermesStartupCheck> logger) : IHostedService
{
    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (options.Problem is { } problem)
        {
            LogNotUsable(logger, problem);
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Problem} Label recognition stays off.")]
    private static partial void LogNotUsable(ILogger logger, string problem);
}
