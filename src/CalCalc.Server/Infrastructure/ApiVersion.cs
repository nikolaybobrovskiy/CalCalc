namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Version of the JSON API shape. The client sends the version it was built for in
/// the <c>X-CalCalc-Api</c> header; a mismatch makes it reload instead of writing data
/// in an old shape. Raise it whenever a request or response shape changes.
/// </summary>
public static class ApiVersion
{
    public const int Current = 1;

    public const string HeaderName = "X-CalCalc-Api";
}
