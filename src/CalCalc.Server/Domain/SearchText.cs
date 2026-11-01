using System.Text;

namespace CalCalc.Server.Domain;

/// <summary>
/// Normalisation for search columns. SQLite's <c>lower()</c> only handles ASCII, so
/// Cyrillic names are lower-cased here and stored in <c>SearchName</c>.
/// </summary>
public static class SearchText
{
    /// <summary>Trims, collapses inner whitespace to one space, lower-cases (invariant) and replaces <c>ё</c> with <c>е</c>.</summary>
    public static string Normalize(string text)
    {
        ArgumentNullException.ThrowIfNull(text);

        var result = new StringBuilder(text.Length);
        var pendingSpace = false;
        foreach (var c in text.Trim())
        {
            if (char.IsWhiteSpace(c))
            {
                pendingSpace = true;
                continue;
            }

            if (pendingSpace)
            {
                result.Append(' ');
                pendingSpace = false;
            }

            var lower = char.ToLowerInvariant(c);
            result.Append(lower == 'ё' ? 'е' : lower);
        }

        return result.ToString();
    }
}
