namespace CalCalc.Server.Domain;

/// <summary>Why a text is not a barcode.</summary>
public enum BarcodeError
{
    /// <summary>Not 8, 12 or 13 digits after removing spaces and hyphens.</summary>
    Length,

    /// <summary>The GS1 check digit (the last digit) is wrong.</summary>
    CheckDigit,
}

/// <summary>
/// The result of <see cref="Barcode.Normalize"/>: no barcode (blank text), a normalised code, or
/// an error.
/// </summary>
public sealed record BarcodeResult(string? Code, BarcodeError? Error)
{
    public static readonly BarcodeResult None = new(null, null);

    public bool IsValid => Error is null;

    /// <summary>The message for <see cref="Error"/>; null when there is none.</summary>
    public string? Message => Error switch
    {
        BarcodeError.Length => Barcode.LengthMessage,
        BarcodeError.CheckDigit => Barcode.CheckDigitMessage,
        _ => null,
    };
}

/// <summary>
/// Product barcodes (design section Barcodes, item 64). A stored barcode is 8 digits (EAN-8) or 13
/// digits (EAN-13; a 12-digit UPC-A code is stored with a leading <c>0</c>), with a right GS1 check
/// digit.
/// </summary>
public static class Barcode
{
    public const int MaxLength = 13;

    public const string LengthMessage = "Barcode must be 8, 12 or 13 digits";

    public const string CheckDigitMessage = "Barcode check digit doesn't match: check the digits";

    /// <summary>
    /// Null or blank text is no barcode. Otherwise spaces and hyphens are removed and the rest must
    /// be 8, 12 or 13 digits with a right check digit. 12 digits get a leading <c>0</c>. 8 digits are
    /// EAN-8 when that check digit is right, otherwise a UPC-E code expanded to its 13-digit form when
    /// its own check digit is right.
    /// </summary>
    public static BarcodeResult Normalize(string? text)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            return BarcodeResult.None;
        }

        var digits = Strip(text);
        if (!IsDigits(digits) || digits.Length is not (8 or 12 or 13))
        {
            return new BarcodeResult(null, BarcodeError.Length);
        }

        var code = Readings(digits).FirstOrDefault();
        return code is null ? new BarcodeResult(null, BarcodeError.CheckDigit) : new BarcodeResult(code, null);
    }

    /// <summary>
    /// The barcodes a search text can mean: for 8 digits both the EAN-8 and the UPC-E reading when
    /// they are valid, for 12 or 13 digits the one code. Empty when the text isn't a barcode.
    /// </summary>
    public static IReadOnlyList<string> QueryCodes(string? q)
    {
        if (string.IsNullOrWhiteSpace(q))
        {
            return [];
        }

        var digits = Strip(q);
        return IsDigits(digits) && digits.Length is 8 or 12 or 13 ? Readings(digits).ToList() : [];
    }

    /// <summary>The valid readings of 8, 12 or 13 digits, EAN-8 before UPC-E.</summary>
    private static IEnumerable<string> Readings(string digits)
    {
        switch (digits.Length)
        {
            case 8:
                if (HasValidCheckDigit(digits))
                {
                    yield return digits;
                }

                if (ExpandUpcE(digits) is { } upcA && HasValidCheckDigit(upcA))
                {
                    yield return "0" + upcA;
                }

                break;
            case 12:
                if (HasValidCheckDigit(digits))
                {
                    yield return "0" + digits;
                }

                break;
            default:
                if (HasValidCheckDigit(digits))
                {
                    yield return digits;
                }

                break;
        }
    }

    /// <summary>
    /// Expands an 8-digit UPC-E code (number system 0 or 1, six digits, check digit) to its
    /// 12-digit UPC-A form, keeping the check digit. Null when the number system is not 0 or 1.
    /// </summary>
    public static string? ExpandUpcE(string upcE)
    {
        ArgumentNullException.ThrowIfNull(upcE);
        if (upcE.Length != 8 || !IsDigits(upcE) || upcE[0] is not ('0' or '1'))
        {
            return null;
        }

        var d = upcE.AsSpan(1, 6);
        var body = d[5] switch
        {
            '0' or '1' or '2' => $"{d[0]}{d[1]}{d[5]}0000{d[2]}{d[3]}{d[4]}",
            '3' => $"{d[0]}{d[1]}{d[2]}00000{d[3]}{d[4]}",
            '4' => $"{d[0]}{d[1]}{d[2]}{d[3]}00000{d[4]}",
            _ => $"{d[0]}{d[1]}{d[2]}{d[3]}{d[4]}0000{d[5]}",
        };

        return upcE[0] + body + upcE[7];
    }

    /// <summary>True when the last digit is the GS1 check digit of the others.</summary>
    public static bool HasValidCheckDigit(string digits)
    {
        ArgumentNullException.ThrowIfNull(digits);
        if (digits.Length < 2 || !IsDigits(digits))
        {
            return false;
        }

        // From the right, leaving out the check digit, the weights are 3, 1, 3, 1, ...
        var sum = 0;
        var weight = 3;
        for (var i = digits.Length - 2; i >= 0; i--)
        {
            sum += (digits[i] - '0') * weight;
            weight = weight == 3 ? 1 : 3;
        }

        return (10 - (sum % 10)) % 10 == digits[^1] - '0';
    }

    private static string Strip(string text) => text.Replace(" ", "", StringComparison.Ordinal).Replace("-", "", StringComparison.Ordinal).Trim();

    private static bool IsDigits(string text) => text.Length > 0 && text.All(char.IsAsciiDigit);
}
