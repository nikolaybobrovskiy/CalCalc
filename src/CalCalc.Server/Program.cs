using CalCalc.Server.Data;
using CalCalc.Server.Features.Auth;
using CalCalc.Server.Features.Days;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Features.Health;
using CalCalc.Server.Features.Manufacturers;
using CalCalc.Server.Features.Mcp;
using CalCalc.Server.Features.OpenFoodFacts;
using CalCalc.Server.Features.Recognition;
using CalCalc.Server.Features.Sync;
using CalCalc.Server.Infrastructure;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting.WindowsServices;
using ModelContextProtocol;
using Serilog;

// A Windows service starts in System32, so the content root (appsettings, wwwroot)
// is the install folder there; otherwise the usual default applies.
var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    ContentRootPath = WindowsServiceHelpers.IsWindowsService() ? AppContext.BaseDirectory : null,
});

builder.Host.UseWindowsService();

builder.Services.AddSingleton(sp => StorageOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>()));

// Serilog: levels from configuration, rotating daily file kept 7 days, console in development.
// Configured from the service provider so test configuration overrides apply.
builder.Services.AddSerilog((services, logger) =>
{
    var storage = services.GetRequiredService<StorageOptions>();
    logger
        .ReadFrom.Configuration(services.GetRequiredService<IConfiguration>())
        .Enrich.FromLogContext()
        .WriteTo.File(
            Path.Combine(storage.LogFolder, "calcalc-.log"),
            rollingInterval: RollingInterval.Day,
            retainedFileCountLimit: 7,
            formatProvider: System.Globalization.CultureInfo.InvariantCulture);

    if (services.GetRequiredService<IHostEnvironment>().IsDevelopment())
    {
        logger.WriteTo.Console(formatProvider: System.Globalization.CultureInfo.InvariantCulture);
    }
},
// Each host owns and disposes its own logger instead of replacing the static Log.Logger;
// otherwise parallel test hosts close each other's loggers and leave log files open.
preserveStaticLogger: true);

builder.Services.AddDbContext<CalCalcDbContext>((services, options) =>
    options.UseSqlite(new SqliteConnectionStringBuilder
    {
        DataSource = services.GetRequiredService<StorageOptions>().DatabasePath,
    }.ToString()));

// Database startup (backup, then migrate) runs while the host is starting, before the
// web server and other hosted services start; a failure stops the app. It is a hosted
// lifecycle service rather than a call after Build() so that it also runs under
// WebApplicationFactory in tests, which stops Program at Build().
builder.Services.AddHostedService<DatabaseStartupService>();
builder.Services.AddHostedService<DatabaseBackupService>();

// Errors other than validation errors carry a "category" (wire conventions). Endpoints set
// it themselves; this fills it in for errors produced by the framework (unmatched routes,
// status code pages, unhandled exceptions).
builder.Services.AddProblemDetails(options => options.CustomizeProblemDetails = context =>
{
    if (context.ProblemDetails is not HttpValidationProblemDetails
        && !context.ProblemDetails.Extensions.ContainsKey("category"))
    {
        context.ProblemDetails.Extensions["category"] = ApiErrors.CategoryForStatus(context.ProblemDetails.Status ?? context.HttpContext.Response.StatusCode);
    }
});
// Enums are strings both ways; only a single member name is accepted when reading.
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new StrictEnumConverterFactory()));

builder.Services.AddScoped<FoodSearch>();
builder.Services.AddCalCalcAuth();
builder.Services.AddHttpContextAccessor();

// Label recognition through Hermes. Off unless all four Hermes settings are set; a partly
// filled section only logs a warning at startup. The client has no timeout of its own:
// each call sets one (Hermes:TimeoutSeconds, or 3 s for the health check).
builder.Services.AddSingleton(sp => HermesOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>()));
builder.Services.AddHostedService<HermesStartupCheck>();
builder.Services.AddSingleton<RecognitionGate>();
builder.Services.AddHttpClient<HermesClient>(http => http.Timeout = Timeout.InfiniteTimeSpan);

// Open Food Facts lookup by barcode. On by default; a BaseUrl that isn't usable turns it off and
// a missing ContactEmail only logs a warning at startup. Each call sets its own timeout.
builder.Services.AddSingleton(sp => OpenFoodFactsOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>()));
builder.Services.AddHostedService<OpenFoodFactsStartupCheck>();
builder.Services.TryAddSingleton(TimeProvider.System);
builder.Services.AddSingleton<OpenFoodFactsRateLimit>();
builder.Services.AddHttpClient<OpenFoodFactsClient>(http => http.Timeout = Timeout.InfiniteTimeSpan);

// Read-only MCP endpoint /mcp for Hermes (design item 77): the tools search_foods and
// recent_entries. Off (404) unless Mcp:Token is set; McpTokenMiddleware checks the Bearer token.
// Stateless: every request stands alone, so no session is kept between Hermes calls.
builder.Services.AddSingleton(sp => McpOptions.FromConfiguration(sp.GetRequiredService<IConfiguration>()));
// Enums as names, and Cyrillic food names as they are (JSON escaping still quotes them safely).
var mcpJson = new System.Text.Json.JsonSerializerOptions(McpJsonUtilities.DefaultOptions)
{
    Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
};
mcpJson.Converters.Add(new System.Text.Json.Serialization.JsonStringEnumConverter());
builder.Services.AddMcpServer()
    .WithHttpTransport(options => options.Stateless = true)
    .WithTools<CalCalcTools>(mcpJson);

var app = builder.Build();

app.UseForwardedHeaders(new Microsoft.AspNetCore.Builder.ForwardedHeadersOptions
{
    // Keep the framework's trusted loopback proxies/networks. Never clear those lists
    // or accept forwarded Host: origin checks use the actual, proxy-preserved Host.
    ForwardedHeaders = Microsoft.AspNetCore.HttpOverrides.ForwardedHeaders.XForwardedProto,
    ForwardLimit = 1,
});
app.UseExceptionHandler();
app.UseStatusCodePages();

app.UseMiddleware<ApiVersionMiddleware>();
app.UseAuthentication();
app.UseMiddleware<ApiSecurityMiddleware>();
app.UseMiddleware<McpTokenMiddleware>();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapAuthEndpoints();
app.MapAdminEndpoints();
app.MapHealthEndpoints();
app.MapFoodEndpoints();
app.MapManufacturerEndpoints();
app.MapEntryEndpoints();
app.MapDayEndpoints();
app.MapSyncEndpoints();
app.MapRecognitionEndpoints();
app.MapOpenFoodFactsEndpoints();
app.MapMcp(McpTokenMiddleware.Path.Value!);

// Front-end routes fall back to index.html; unknown /api and /mcp paths stay 404. Paths that
// look like files (sw.js, assets) are left to the static files middleware, so a
// missing file is a 404 and not index.html.
app.MapFallbackToFile("{*path:nonfile:regex(^(?!(api|mcp)(/|$)).*$)}", "index.html");

await app.RunAsync();

/// <summary>Entry point; public so integration tests can start the app.</summary>
public partial class Program;
