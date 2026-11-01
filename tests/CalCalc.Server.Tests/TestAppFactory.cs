using CalCalc.Server.Infrastructure;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;

namespace CalCalc.Server.Tests;

/// <summary>
/// Starts the real app for one test class (use it through <c>IClassFixture</c>).
/// Each instance gets its own temporary folder; <c>Storage:DataFolder</c> and
/// <c>Backup:Folder</c> point inside it, so startup work (backup and migration)
/// runs for real but only on temporary files. Tests use unique food names instead of
/// resetting the database.
/// </summary>
public class TestAppFactory : WebApplicationFactory<Program>
{
    public TestAppFactory()
    {
        var root = Environment.GetEnvironmentVariable("TMPDIR");
        if (string.IsNullOrWhiteSpace(root))
        {
            root = Path.GetTempPath();
        }

        RootFolder = Path.Combine(root, "calcalc-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(RootFolder);
    }

    public string RootFolder { get; }

    public string DataFolder => Path.Combine(RootFolder, "data");

    public string BackupFolder => Path.Combine(RootFolder, "backups");

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        ArgumentNullException.ThrowIfNull(builder);

        builder.UseEnvironment("Testing");

        builder.ConfigureAppConfiguration((_, configuration) =>
            configuration.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Storage:DataFolder"] = DataFolder,
                ["Backup:Folder"] = BackupFolder,
            }));

        builder.ConfigureTestServices(ConfigureTestServices);
    }

    /// <summary>
    /// Replaces services that must not run in tests: the daily
    /// <see cref="DatabaseBackupService"/> is removed. M6 adds replacing the primary handler
    /// of <c>HermesClient</c> with a <c>FakeHttpMessageHandler</c>.
    /// </summary>
    protected virtual void ConfigureTestServices(IServiceCollection services)
    {
        RemoveHostedService<DatabaseBackupService>(services);
    }

    /// <summary>Removes a hosted service registration so it does not start in tests.</summary>
    protected static void RemoveHostedService<TService>(IServiceCollection services)
        where TService : class, IHostedService
    {
        ArgumentNullException.ThrowIfNull(services);

        var registrations = services
            .Where(d => d.ServiceType == typeof(IHostedService)
                && (d.ImplementationType == typeof(TService)
                    || d.ImplementationFactory?.Method.ReturnType == typeof(TService)))
            .ToList();

        foreach (var registration in registrations)
        {
            services.Remove(registration);
        }
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);

        if (disposing)
        {
            SqliteConnection.ClearAllPools();
            DeleteRootFolder();
        }
    }

    public override async ValueTask DisposeAsync()
    {
        await base.DisposeAsync();
        SqliteConnection.ClearAllPools();
        DeleteRootFolder();
        GC.SuppressFinalize(this);
    }

    /// <summary>
    /// Deletes the temporary folder. Retries briefly, because on Windows a file closed a
    /// moment ago (a pooled SQLite connection, the log file) can still block the delete.
    /// </summary>
    private void DeleteRootFolder()
    {
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                if (Directory.Exists(RootFolder))
                {
                    Directory.Delete(RootFolder, recursive: true);
                }

                return;
            }
            catch (Exception ex) when (attempt < 10 && ex is IOException or UnauthorizedAccessException)
            {
                SqliteConnection.ClearAllPools();
                Thread.Sleep(100);
            }
        }
    }
}
