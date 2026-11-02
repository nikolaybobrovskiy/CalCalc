using System.Security.Cryptography;
using System.Text.RegularExpressions;
using CalCalc.Server.Data;
using CalCalc.Server.Infrastructure;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;

namespace CalCalc.Server.Tests;

/// <summary>
/// Database startup and backups. Each test starts its own app (not a class fixture),
/// because the database must be prepared before the app starts.
/// </summary>
public sealed partial class StartupBackupTests
{
    [Fact]
    public async Task FreshDatabaseIsCreatedAndMigratedWithoutBackup()
    {
        await using var factory = new TestAppFactory();

        _ = factory.Services; // starts the app

        Assert.True(File.Exists(Path.Combine(factory.DataFolder, "calcalc.db")));
        await using (var scope = factory.Services.CreateAsyncScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
            Assert.Empty(await db.Database.GetPendingMigrationsAsync());
            Assert.Equal("wal", await ScalarAsync(db, "PRAGMA journal_mode;"));
        }

        Assert.False(Directory.Exists(factory.BackupFolder) && Directory.EnumerateFiles(factory.BackupFolder).Any());
    }

    [Fact]
    public async Task ExistingDatabaseWithPendingMigrationGetsVerifiedBackupFirst()
    {
        await using var factory = new TestAppFactory();
        var databasePath = Path.Combine(factory.DataFolder, "calcalc.db");
        CreateUnmigratedDatabase(databasePath, "breakfast before upgrade");

        _ = factory.Services;

        var backup = Assert.Single(Directory.GetFiles(factory.BackupFolder));
        Assert.Matches(PreMigrationName(), Path.GetFileName(backup));
        Assert.Equal("breakfast before upgrade", ReadMarker(backup));
        Assert.False(TableExists(backup, "__EFMigrationsHistory"));

        await using var scope = factory.Services.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        Assert.Empty(await db.Database.GetPendingMigrationsAsync());
    }

    [Fact]
    public async Task UnwritableBackupFolderMakesStartupFailAndLeavesDatabaseUnchanged()
    {
        await using var factory = new TestAppFactory();
        var databasePath = Path.Combine(factory.DataFolder, "calcalc.db");
        CreateUnmigratedDatabase(databasePath, "lunch before upgrade");

        // A file where the backup folder should be: the folder cannot be created or written.
        await File.WriteAllTextAsync(factory.BackupFolder, "not a folder");
        var hashBefore = await HashAsync(databasePath);

        var error = Assert.ThrowsAny<Exception>(() => factory.Services);

        Assert.Contains(Flatten(error), e => e.Message.Contains("pre-migration backup", StringComparison.Ordinal));
        SqliteConnection.ClearAllPools();
        Assert.Equal(hashBefore, await HashAsync(databasePath));
        Assert.False(TableExists(databasePath, "__EFMigrationsHistory"));
        Assert.False(TableExists(databasePath, "Foods"));
    }

    [Fact]
    public void RestoredBackupOpensWithBackedUpDataAfterLeftoverWalFilesAreDeleted()
    {
        using var folder = new TempFolder();
        var databasePath = Path.Combine(folder.Path, "calcalc.db");
        var backupPath = Path.Combine(folder.Path, "backups", "calcalc-20261101T080000Z.db");

        CreateUnmigratedDatabase(databasePath, "kept");
        Execute(databasePath, "PRAGMA journal_mode=WAL;");
        DatabaseStartup.WriteVerifiedBackup(databasePath, backupPath);

        // A later change, captured while it still sits in the -wal file.
        byte[] wal;
        byte[] shm;
        using (var connection = Open(databasePath))
        {
            using var command = connection.CreateCommand();
            command.CommandText = "UPDATE Marker SET Text = 'changed after backup';";
            command.ExecuteNonQuery();
            wal = ReadShared(databasePath + "-wal");
            shm = ReadShared(databasePath + "-shm");
        }

        // The service stopped and left -wal/-shm files behind.
        File.WriteAllBytes(databasePath + "-wal", wal);
        File.WriteAllBytes(databasePath + "-shm", shm);

        // Restore procedure from docs/operations.md: delete -wal and -shm, copy the backup over.
        File.Delete(databasePath + "-wal");
        File.Delete(databasePath + "-shm");
        File.Copy(backupPath, databasePath, overwrite: true);

        Assert.Equal("kept", ReadMarker(databasePath));
    }

    [Fact]
    public void DailyBackupIsWrittenAndOnlyTheNewestCopiesAreKept()
    {
        using var folder = new TempFolder();
        var storage = new StorageOptions
        {
            DataFolder = folder.Path,
            BackupFolder = Path.Combine(folder.Path, "backups"),
            BackupKeep = 2,
        };
        CreateUnmigratedDatabase(storage.DatabasePath, "dinner");
        Execute(storage.DatabasePath, "PRAGMA journal_mode=WAL;");
        Directory.CreateDirectory(storage.BackupFolder);
        var older = new[] { "calcalc-20261028T080000Z.db", "calcalc-20261029T080000Z.db", "calcalc-20261030T080000Z.db" };
        foreach (var name in older)
        {
            File.WriteAllText(Path.Combine(storage.BackupFolder, name), "old");
        }

        var preMigration = Path.Combine(storage.BackupFolder, "calcalc-premigrate-20261027T080000Z-v1-1.0.0.db");
        File.WriteAllText(preMigration, "pre-migration");

        new DatabaseBackupService(storage, NullLogger<DatabaseBackupService>.Instance).RunOnce();

        var daily = Directory.GetFiles(storage.BackupFolder, "calcalc-2*.db").Select(Path.GetFileName).Order(StringComparer.Ordinal).ToList();
        Assert.Equal(2, daily.Count);
        Assert.Equal("calcalc-20261030T080000Z.db", daily[0]);
        Assert.Equal("dinner", ReadMarker(Path.Combine(storage.BackupFolder, daily[1]!)));
        Assert.True(File.Exists(preMigration));
        Assert.Empty(Directory.GetFiles(storage.BackupFolder, "*.tmp"));
        Assert.Empty(Directory.GetFiles(storage.BackupFolder, "*-wal"));
        Assert.Empty(Directory.GetFiles(storage.BackupFolder, "*-shm"));
        Assert.True(DatabaseBackupService.NewestDailyBackupTime(storage.BackupFolder) > DateTime.UtcNow.AddMinutes(-5));
    }

    [Fact]
    public void DailyBackupFailureDoesNotThrow()
    {
        using var folder = new TempFolder();
        var storage = new StorageOptions
        {
            DataFolder = folder.Path,
            BackupFolder = Path.Combine(folder.Path, "backups"),
            BackupKeep = 30,
        };
        CreateUnmigratedDatabase(storage.DatabasePath, "snack");
        File.WriteAllText(storage.BackupFolder, "not a folder");

        new DatabaseBackupService(storage, NullLogger<DatabaseBackupService>.Instance).RunOnce();

        Assert.True(File.Exists(storage.BackupFolder));
    }

    [Fact]
    public void BackupIncludesChangesStillInTheWalFile()
    {
        using var folder = new TempFolder();
        var databasePath = Path.Combine(folder.Path, "calcalc.db");
        var backupPath = Path.Combine(folder.Path, "backups", "calcalc-20261101T120000Z.db");
        CreateUnmigratedDatabase(databasePath, "before");

        using var connection = Open(databasePath);
        using (var command = connection.CreateCommand())
        {
            // Keep the committed change in the -wal file (no checkpoint) while the backup runs.
            command.CommandText = "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE Marker SET Text = 'oatmeal in wal';";
            command.ExecuteNonQuery();
        }

        Assert.True(new FileInfo(databasePath + "-wal").Length > 0);

        DatabaseStartup.WriteVerifiedBackup(databasePath, backupPath);

        Assert.Equal("oatmeal in wal", ReadMarker(backupPath));
        Assert.False(File.Exists(backupPath + "-wal"));
    }

    [Fact]
    public void BackupNamesWithoutAValidTimeAreIgnored()
    {
        using var folder = new TempFolder();
        File.WriteAllText(Path.Combine(folder.Path, "calcalc-20261301T080000Z.db"), "month 13");

        Assert.Null(DatabaseBackupService.NewestDailyBackupTime(folder.Path));

        File.WriteAllText(Path.Combine(folder.Path, "calcalc-20261030T080000Z.db"), "valid");
        Assert.Equal(new DateTime(2026, 10, 30, 8, 0, 0, DateTimeKind.Utc), DatabaseBackupService.NewestDailyBackupTime(folder.Path));
    }

    [Theory]
    [InlineData("calcalc-20261301T080000Z.db")] // month 13
    [InlineData("calcalc-20990101T000000Z.db")] // written while the clock was far ahead
    public async Task BackupServiceKeepsRunningWithAnOddBackupName(string oddName)
    {
        using var folder = new TempFolder();
        var storage = new StorageOptions
        {
            DataFolder = folder.Path,
            BackupFolder = Path.Combine(folder.Path, "backups"),
            BackupKeep = 30,
        };
        CreateUnmigratedDatabase(storage.DatabasePath, "tea");
        Directory.CreateDirectory(storage.BackupFolder);
        File.WriteAllText(Path.Combine(storage.BackupFolder, oddName), "odd");

        using var service = new DatabaseBackupService(storage, NullLogger<DatabaseBackupService>.Instance);
        await service.StartAsync(CancellationToken.None);

        // No usable backup exists, so the first one runs at once.
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (DatabaseBackupService.NewestDailyBackupTime(storage.BackupFolder) is null && DateTime.UtcNow < deadline)
        {
            await Task.Delay(50);
        }

        Assert.NotNull(DatabaseBackupService.NewestDailyBackupTime(storage.BackupFolder));
        await Task.Delay(200);
        Assert.False(service.ExecuteTask!.IsCompleted);
        Assert.True(File.Exists(Path.Combine(storage.BackupFolder, oddName)));
        await service.StopAsync(CancellationToken.None);
    }

    [GeneratedRegex(@"^calcalc-premigrate-\d{8}T\d{6}Z-v3-[0-9A-Za-z.+\-_]+\.db$")]
    private static partial Regex PreMigrationName();

    /// <summary>A database with data but no migration history, so InitialCreate is pending.</summary>
    private static void CreateUnmigratedDatabase(string path, string marker)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        using var connection = Open(path);
        using var command = connection.CreateCommand();
        command.CommandText = "CREATE TABLE Marker (Text TEXT NOT NULL); INSERT INTO Marker (Text) VALUES ($text);";
        command.Parameters.AddWithValue("$text", marker);
        command.ExecuteNonQuery();
    }

    private static string? ReadMarker(string path)
    {
        using var connection = Open(path);
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT Text FROM Marker;";
        return command.ExecuteScalar() as string;
    }

    private static bool TableExists(string path, string table)
    {
        using var connection = Open(path);
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = $name;";
        command.Parameters.AddWithValue("$name", table);
        return (long)command.ExecuteScalar()! > 0;
    }

    private static void Execute(string path, string sql)
    {
        using var connection = Open(path);
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private static SqliteConnection Open(string path)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Pooling = false }.ToString());
        connection.Open();
        return connection;
    }

    private static async Task<string?> ScalarAsync(CalCalcDbContext db, string sql)
    {
        var connection = db.Database.GetDbConnection();
        await db.Database.OpenConnectionAsync();
        try
        {
            await using var command = connection.CreateCommand();
            command.CommandText = sql;
            return await command.ExecuteScalarAsync() as string;
        }
        finally
        {
            await db.Database.CloseConnectionAsync();
        }
    }

    private static byte[] ReadShared(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var copy = new MemoryStream();
        stream.CopyTo(copy);
        return copy.ToArray();
    }

    private static async Task<string> HashAsync(string path) =>
        Convert.ToHexString(SHA256.HashData(await File.ReadAllBytesAsync(path)));

    private static IEnumerable<Exception> Flatten(Exception error)
    {
        for (Exception? e = error; e is not null; e = e.InnerException)
        {
            yield return e;
            if (e is AggregateException aggregate)
            {
                foreach (var inner in aggregate.InnerExceptions.SelectMany(Flatten))
                {
                    yield return inner;
                }
            }
        }
    }

    /// <summary>A temporary folder under <c>TMPDIR</c> (or the system temp folder), deleted on dispose.</summary>
    private sealed class TempFolder : IDisposable
    {
        public TempFolder()
        {
            var root = Environment.GetEnvironmentVariable("TMPDIR");
            if (string.IsNullOrWhiteSpace(root))
            {
                root = System.IO.Path.GetTempPath();
            }

            Path = System.IO.Path.Combine(root, "calcalc-tests", Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            SqliteConnection.ClearAllPools();
            Directory.Delete(Path, recursive: true);
        }
    }
}
