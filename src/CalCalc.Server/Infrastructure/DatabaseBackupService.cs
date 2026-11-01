using System.Globalization;
using System.Text.RegularExpressions;

namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Daily database backup. At startup (when the newest daily backup is older than 24 h
/// or missing) and then every 24 h, writes <c>calcalc-&lt;utc&gt;.db</c> to the backup
/// folder with the same verified <c>*.tmp</c> + integrity check + rename rule as
/// <see cref="DatabaseStartup"/>, then deletes all but the newest <c>Backup:Keep</c>
/// daily copies. Pre-migration backups are never deleted here. Failures are logged and
/// do not stop the app. Logs outcome and size only.
/// </summary>
public sealed partial class DatabaseBackupService(StorageOptions storage, ILogger<DatabaseBackupService> logger) : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromHours(24);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Leave StartAsync at once; the first backup may run right away.
        await Task.Yield();

        var wait = TimeUntilFirstBackup();
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (wait > TimeSpan.Zero)
                {
                    await Task.Delay(wait, stoppingToken);
                }

                RunOnce();
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return; // The app is stopping.
            }
            catch (Exception ex)
            {
                // Nothing here may stop the app; try again in 24 h.
                LogBackupFailed(logger, ex);
            }

            wait = Interval;
        }
    }

    /// <summary>
    /// Time until the first backup, between zero and 24 h: zero when the newest daily backup
    /// is older than 24 h or missing. If the folder cannot be read, the failure is logged and
    /// the backup runs now (where it fails and is logged again, then retried in 24 h).
    /// </summary>
    private TimeSpan TimeUntilFirstBackup()
    {
        try
        {
            var wait = NewestDailyBackupTime(storage.BackupFolder) is { } last
                ? last + Interval - DateTime.UtcNow
                : TimeSpan.Zero;
            return wait < TimeSpan.Zero ? TimeSpan.Zero : wait > Interval ? Interval : wait;
        }
        catch (Exception ex)
        {
            LogBackupFailed(logger, ex);
            return TimeSpan.Zero;
        }
    }

    /// <summary>Writes one daily backup and applies retention. Never throws.</summary>
    public void RunOnce()
    {
        try
        {
            var fileName = string.Create(
                CultureInfo.InvariantCulture,
                $"calcalc-{DateTime.UtcNow.ToString(DatabaseStartup.FileTimeFormat, CultureInfo.InvariantCulture)}.db");
            var size = DatabaseStartup.WriteVerifiedBackup(storage.DatabasePath, Path.Combine(storage.BackupFolder, fileName));
            LogBackupWritten(logger, size);

            DeleteOldDailyBackups(storage.BackupFolder, storage.BackupKeep);
        }
        catch (Exception ex)
        {
            LogBackupFailed(logger, ex);
        }
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Daily backup written ({Size} bytes)")]
    private static partial void LogBackupWritten(ILogger logger, long size);

    [LoggerMessage(Level = LogLevel.Error, Message = "Daily backup failed")]
    private static partial void LogBackupFailed(ILogger logger, Exception exception);

    /// <summary>UTC time of the newest daily backup in the folder, from its file name; null if none.</summary>
    public static DateTime? NewestDailyBackupTime(string folder) =>
        DailyBackups(folder).Select(b => (DateTime?)b.Time).FirstOrDefault();

    /// <summary>Deletes all but the newest <paramref name="keep"/> daily backups (at least one is kept).</summary>
    public static void DeleteOldDailyBackups(string folder, int keep)
    {
        foreach (var backup in DailyBackups(folder).Skip(Math.Max(keep, 1)))
        {
            backup.File.Delete();
        }
    }

    /// <summary>
    /// Daily backups (not pre-migration ones), newest first. Files whose name holds no
    /// valid time (for example month 13) or a time in the future (written while the clock
    /// was ahead) are ignored: they neither delay the next backup nor count for retention.
    /// </summary>
    private static List<(FileInfo File, DateTime Time)> DailyBackups(string folder)
    {
        var result = new List<(FileInfo File, DateTime Time)>();
        if (!Directory.Exists(folder))
        {
            return result;
        }

        var now = DateTime.UtcNow;
        foreach (var file in new DirectoryInfo(folder).EnumerateFiles("calcalc-*.db"))
        {
            var match = DailyBackupName().Match(file.Name);
            if (match.Success && DateTime.TryParseExact(
                    match.Groups["time"].Value,
                    DatabaseStartup.FileTimeFormat,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal,
                    out var time)
                && time <= now)
            {
                result.Add((file, time));
            }
        }

        result.Sort((a, b) => b.Time.CompareTo(a.Time));
        return result;
    }

    [GeneratedRegex(@"^calcalc-(?<time>\d{8}T\d{6}Z)\.db$", RegexOptions.CultureInvariant)]
    private static partial Regex DailyBackupName();
}
