using System.Text.Json;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.Extensions.Options;

namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Error responses. Validation errors use <c>ValidationProblemDetails</c>; other errors use
/// <c>ProblemDetails</c> with an extension field <c>category</c>.
/// </summary>
public static class ApiErrors
{
    public const string NotFoundCategory = "not_found";
    public const string ConflictCategory = "conflict";

    /// <summary>Category for an error produced by the framework rather than by an endpoint.</summary>
    public static string CategoryForStatus(int status) => status switch
    {
        StatusCodes.Status404NotFound => NotFoundCategory,
        StatusCodes.Status405MethodNotAllowed => "method_not_allowed",
        StatusCodes.Status409Conflict => ConflictCategory,
        >= 500 => "server_error",
        _ => "bad_request",
    };

    public static ProblemHttpResult NotFound(string detail) =>
        TypedResults.Problem(
            detail: detail,
            statusCode: StatusCodes.Status404NotFound,
            title: "Not found",
            extensions: new Dictionary<string, object?> { ["category"] = NotFoundCategory });

    public static ProblemHttpResult Conflict(string detail) =>
        TypedResults.Problem(
            detail: detail,
            statusCode: StatusCodes.Status409Conflict,
            title: "Conflict",
            extensions: new Dictionary<string, object?> { ["category"] = ConflictCategory });

    public static ValidationProblem Validation(ValidationErrors errors)
    {
        ArgumentNullException.ThrowIfNull(errors);
        return TypedResults.ValidationProblem(errors.ToDictionary());
    }

    public static ValidationProblem Validation(string key, string message)
    {
        var errors = new ValidationErrors();
        errors.Add(key, message);
        return Validation(errors);
    }
}

/// <summary>Collects field errors keyed by camelCase JSON path, for example <c>newFood.portions[1].grams</c>.</summary>
public sealed class ValidationErrors
{
    private readonly Dictionary<string, List<string>> _errors = new(StringComparer.Ordinal);

    public bool HasErrors => _errors.Count > 0;

    public void Add(string key, string message)
    {
        if (!_errors.TryGetValue(key, out var messages))
        {
            messages = [];
            _errors[key] = messages;
        }

        messages.Add(message);
    }

    public bool Contains(string key) => _errors.ContainsKey(key);

    public Dictionary<string, string[]> ToDictionary() =>
        _errors.ToDictionary(e => e.Key, e => e.Value.ToArray(), StringComparer.Ordinal);
}

/// <summary>
/// Reads JSON request bodies with the app's JSON options. A body that cannot be read
/// (bad JSON, a wrong type, an enum value that does not exist) becomes a field error
/// keyed by the JSON path of the bad value, instead of a bare <c>400</c>.
/// </summary>
public static class JsonBody
{
    public const string BodyKey = "body";

    public static async Task<(T? Value, ValidationProblem? Error)> ReadAsync<T>(HttpContext context)
        where T : class
    {
        ArgumentNullException.ThrowIfNull(context);

        var options = context.RequestServices
            .GetRequiredService<IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions>>()
            .Value.SerializerOptions;

        try
        {
            var value = await JsonSerializer.DeserializeAsync<T>(context.Request.Body, options, context.RequestAborted);
            return value is null
                ? (null, ApiErrors.Validation(BodyKey, "A request body is required."))
                : (value, null);
        }
        catch (JsonException ex)
        {
            return (null, ApiErrors.Validation(KeyFromPath(ex.Path), "The value is not valid."));
        }
    }

    /// <summary>Turns <c>$.newFood.portions[1].grams</c> into <c>newFood.portions[1].grams</c>.</summary>
    public static string KeyFromPath(string? path)
    {
        if (string.IsNullOrEmpty(path) || path == "$")
        {
            return BodyKey;
        }

        return path.StartsWith("$.", StringComparison.Ordinal) ? path[2..] : path.TrimStart('$');
    }
}
