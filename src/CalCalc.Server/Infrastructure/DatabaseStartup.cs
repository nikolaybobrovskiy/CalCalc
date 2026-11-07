using System.Globalization;
using System.Reflection;
using System.Text;
using CalCalc.Server.Data;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Startup work for the database: creates the data folder, writes a verified backup
/// before pending migrations are applied to an existing database, migrates, and turns
/// on WAL mode. If the pre-migration backup cannot be written, startup fails and no
/// migration runs.
/// </summary>
public static partial class DatabaseStartup
{
    /// <summary>Format of the UTC time in backup file names.</summary>
    public const string FileTimeFormat = "yyyyMMdd'T'HHmmss'Z'";

    public static async Task InitializeAsync(IServiceProvider services, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(services);

        var storage = services.GetRequiredService<StorageOptions>();
        var logger = services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(DatabaseStartup));

        Directory.CreateDirectory(storage.DataFolder);

        await using var scope = services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();

        if (File.Exists(storage.DatabasePath))
        {
            var pending = (await db.Database.GetPendingMigrationsAsync(cancellationToken)).ToList();
            if (pending.Count > 0)
            {
                var fileName = string.Create(
                    CultureInfo.InvariantCulture,
                    $"calcalc-premigrate-{DateTime.UtcNow.ToString(FileTimeFormat, CultureInfo.InvariantCulture)}-v{ApiVersion.Current}-{BuildVersionForFileName()}.db");
                try
                {
                    var size = WriteVerifiedBackup(storage.DatabasePath, Path.Combine(storage.BackupFolder, fileName));
                    LogBackupWritten(logger, size, pending.Count);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    LogBackupFailed(logger, ex);
                    throw new InvalidOperationException("The pre-migration backup could not be written; no migration was run.", ex);
                }
            }
        }

        await db.Database.MigrateAsync(cancellationToken);
        await db.Database.ExecuteSqlRawAsync("PRAGMA journal_mode=WAL;", cancellationToken);
        await CalCalc.Server.Features.Auth.AuthEndpoints.BootstrapAsync(services, cancellationToken);
    }

    /// <summary>
    /// Copies the database with SQLite's online backup API to <c>target.tmp</c>, reopens the
    /// copy and checks it with <c>PRAGMA integrity_check</c>, and only then renames it to
    /// <paramref name="targetPath"/>. The backup counts as complete only after that check
    /// passes. Creates the target folder if missing. Returns the size of the backup in bytes.
    /// </summary>
    public static long WriteVerifiedBackup(string sourcePath, string targetPath)
    {
        ArgumentException.ThrowIfNullOrEmpty(sourcePath);
        ArgumentException.ThrowIfNullOrEmpty(targetPath);

        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(targetPath))!);
        var tempPath = targetPath + ".tmp";

        try
        {
            File.Delete(tempPath);

            using (var source = new SqliteConnection(ConnectionString(sourcePath, SqliteOpenMode.ReadWrite)))
            using (var target = new SqliteConnection(ConnectionString(tempPath, SqliteOpenMode.ReadWriteCreate)))
            {
                source.Open();
                target.Open();
                source.BackupDatabase(target);

                // The copy inherits WAL mode from a WAL source; switch it back so the backup
                // is one self-contained file with no -wal/-shm companions.
                using var journal = target.CreateCommand();
                journal.CommandText = "PRAGMA journal_mode=DELETE;";
                journal.ExecuteNonQuery();
            }

            using (var check = new SqliteConnection(ConnectionString(tempPath, SqliteOpenMode.ReadOnly)))
            {
                check.Open();
                using var command = check.CreateCommand();
                command.CommandText = "PRAGMA integrity_check;";
                var result = command.ExecuteScalar() as string;
                if (!string.Equals(result, "ok", StringComparison.Ordinal))
                {
                    throw new InvalidOperationException("The backup copy failed the integrity check.");
                }
            }

            File.Move(tempPath, targetPath);
            return new FileInfo(targetPath).Length;
        }
        catch
        {
            TryDelete(tempPath);
            TryDelete(tempPath + "-wal");
            TryDelete(tempPath + "-shm");
            throw;
        }
    }

    /// <summary>The build's informational version, with characters unsafe in file names replaced.</summary>
    public static string BuildVersionForFileName()
    {
        var version = typeof(DatabaseStartup).Assembly
            .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "unknown";

        var result = new StringBuilder(version.Length);
        foreach (var c in version)
        {
            result.Append(char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '+' ? c : '_');
        }

        return result.ToString();
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Pre-migration backup written ({Size} bytes) before {Count} pending migration(s)")]
    private static partial void LogBackupWritten(ILogger logger, long size, int count);

    [LoggerMessage(Level = LogLevel.Critical, Message = "Pre-migration backup failed; no migration was run and the app stops")]
    private static partial void LogBackupFailed(ILogger logger, Exception exception);

    // Pooling is off so no connection keeps the files open after the backup.
    private static string ConnectionString(string path, SqliteOpenMode mode) =>
        new SqliteConnectionStringBuilder { DataSource = path, Mode = mode, Pooling = false }.ToString();

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}

/// <summary>
/// Runs <see cref="DatabaseStartup.InitializeAsync"/> while the host is starting, before
/// any hosted service or the web server starts. An exception here makes the host fail to
/// start, so the app (or Windows service) stops.
/// </summary>
public sealed class DatabaseStartupService(IServiceProvider services) : IHostedLifecycleService
{
    public Task StartingAsync(CancellationToken cancellationToken) =>
        DatabaseStartup.InitializeAsync(services, cancellationToken);

    public Task StartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StartedAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StoppingAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StoppedAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
