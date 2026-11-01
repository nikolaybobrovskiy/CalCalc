using System.Text.Json.Serialization;
using CalCalc.Server.Features.Health;
using CalCalc.Server.Infrastructure;
using Microsoft.Extensions.Hosting.WindowsServices;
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
});

builder.Services.AddProblemDetails();
builder.Services.ConfigureHttpJsonOptions(options =>
    options.SerializerOptions.Converters.Add(new JsonStringEnumConverter()));

var app = builder.Build();

app.UseExceptionHandler();
app.UseStatusCodePages();

app.UseMiddleware<ApiVersionMiddleware>();

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapHealthEndpoints();

// Front-end routes fall back to index.html; unknown /api paths stay 404.
app.MapFallbackToFile("{*path:regex(^(?!api(/|$)).*$)}", "index.html");

await app.RunAsync();

/// <summary>Entry point; public so integration tests can start the app.</summary>
public partial class Program;
