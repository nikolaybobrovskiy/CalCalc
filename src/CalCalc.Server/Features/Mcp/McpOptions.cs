using System.Security.Cryptography;
using System.Text;

namespace CalCalc.Server.Features.Mcp;

/// <summary>
/// The <c>Mcp</c> configuration section (design item 77). The read-only MCP endpoint
/// <c>/mcp</c> is on only when <see cref="Token"/> is set.
/// </summary>
public sealed class McpOptions
{
    public const string SectionName = "Mcp";

    /// <summary>The Bearer token Hermes sends. Never logged.</summary>
    public string? Token { get; init; }

    public bool Enabled => !string.IsNullOrWhiteSpace(Token);

    /// <summary>
    /// True when <paramref name="sent"/> is the configured token. Both sides are hashed first,
    /// so the comparison takes the same time whatever the length or content of the sent value.
    /// </summary>
    public bool Matches(string? sent)
    {
        if (!Enabled || sent is null)
        {
            return false;
        }

        var expected = SHA256.HashData(Encoding.UTF8.GetBytes(Token!.Trim()));
        var actual = SHA256.HashData(Encoding.UTF8.GetBytes(sent));
        return CryptographicOperations.FixedTimeEquals(expected, actual);
    }

    public static McpOptions FromConfiguration(IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);
        return configuration.GetSection(SectionName).Get<McpOptions>() ?? new McpOptions();
    }
}
