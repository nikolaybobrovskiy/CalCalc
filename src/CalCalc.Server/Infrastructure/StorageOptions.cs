namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Storage and backup folders from configuration (<c>Storage:DataFolder</c>,
/// <c>Backup:Folder</c>, <c>Backup:Keep</c>), with relative paths already resolved.
/// </summary>
public sealed class StorageOptions
{
    public const string DatabaseFileName = "calcalc.db";

    public required string DataFolder { get; init; }

    public required string BackupFolder { get; init; }

    public required int BackupKeep { get; init; }

    public string DatabasePath => Path.Combine(DataFolder, DatabaseFileName);

    public string LogFolder => Path.Combine(DataFolder, "logs");

    /// <summary>
    /// Reads the settings. A relative folder resolves against the app's install folder
    /// (<see cref="AppContext.BaseDirectory"/>), not the working directory, because a
    /// Windows service starts in System32.
    /// </summary>
    public static StorageOptions FromConfiguration(IConfiguration configuration)
    {
        ArgumentNullException.ThrowIfNull(configuration);

        return new StorageOptions
        {
            DataFolder = ResolveFolder(configuration["Storage:DataFolder"], "data"),
            BackupFolder = ResolveFolder(configuration["Backup:Folder"], "backups"),
            BackupKeep = configuration.GetValue("Backup:Keep", 30),
        };
    }

    public static string ResolveFolder(string? configured, string fallback)
    {
        var folder = string.IsNullOrWhiteSpace(configured) ? fallback : configured.Trim();
        return Path.GetFullPath(Path.IsPathRooted(folder) ? folder : Path.Combine(AppContext.BaseDirectory, folder));
    }
}
