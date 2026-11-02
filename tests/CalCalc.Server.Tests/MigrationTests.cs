using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

namespace CalCalc.Server.Tests;

/// <summary>
/// The PortionOnlyFoods migration applied to a database that already holds entries
/// (created by the InitialCreate migration). Existing rows must stay valid.
/// </summary>
public sealed class MigrationTests : IDisposable
{
    private readonly string _folder = Path.Combine(
        Environment.GetEnvironmentVariable("TMPDIR") is { Length: > 0 } root ? root : Path.GetTempPath(),
        "calcalc-tests",
        "migration-" + Guid.NewGuid().ToString("N"));

    public MigrationTests() => Directory.CreateDirectory(_folder);

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                if (Directory.Exists(_folder))
                {
                    Directory.Delete(_folder, recursive: true);
                }

                return;
            }
            catch (Exception ex) when (attempt < 10 && ex is IOException or UnauthorizedAccessException)
            {
                Thread.Sleep(100);
            }
        }
    }

    private static CalCalcDbContext CreateContext(string file) => new(new DbContextOptionsBuilder<CalCalcDbContext>()
        .UseSqlite(new SqliteConnectionStringBuilder { DataSource = file }.ToString())
        .Options);

    [Fact]
    public async Task MigrationKeepsExistingEntriesAndAllowsPortionOnlyFoods()
    {
        var file = Path.Combine(_folder, "calcalc.db");
        var entryId = Guid.Parse("6f1c2c3e-8d4b-4a51-9a49-1a2b3c4d5e6f");

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("InitialCreate");
            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = """
                INSERT INTO Manufacturers (Name, SearchName, IsArchived) VALUES ('Danone', 'danone', 0);
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Yogurt', 'yogurt', 1, 0, 'Per100g', 60, 4, 2, 6, NULL, 'Manual', 1, '2026-11-01 08:00:00',
                    0, '2026-11-01 08:00:00', '2026-11-01 08:00:00');
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Teriyaki bowl', 'teriyaki bowl', NULL, 0, 'PerPortion', 400, 24, 10, 52, 200, 'Manual', 0, NULL,
                    0, '2026-11-01 08:00:00', '2026-11-01 08:00:00');
                INSERT INTO Entries (Id, Date, LoggedAt, FoodId, FoodName, Grams, PortionFraction, KcalPer100g, ProteinPer100g,
                    FatPer100g, CarbsPer100g, Kcal, Protein, Fat, Carbs)
                VALUES ('6f1c2c3e-8d4b-4a51-9a49-1a2b3c4d5e6f', '2026-11-01', '2026-11-01 08:00:00', 1, 'Yogurt',
                    180, NULL, 60, 4, 2, 6, 108, 7.2, 3.6, 10.8);
                """;
            await command.ExecuteNonQueryAsync();
        }

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync();

            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = "SELECT Id, Date, Grams FROM Entries;";
            await using var reader = await command.ExecuteReaderAsync();
            var rows = new List<string>();
            while (await reader.ReadAsync())
            {
                rows.Add($"{reader.GetValue(0)}|{reader.GetValue(1)}|{reader.GetValue(2)}");
            }

            Assert.Equal(["6f1c2c3e-8d4b-4a51-9a49-1a2b3c4d5e6f|2026-11-01|180"], rows);
            var listed = await db.Entries.AsNoTracking().ToListAsync();
            Assert.Equal(180m, Assert.Single(listed).Grams);
            Assert.Equal(entryId, Assert.Single(listed).Id);
        }

        await using (var db = CreateContext(file))
        {
            var entry = await db.Entries.AsNoTracking().SingleAsync(e => e.Date == new DateOnly(2026, 11, 1));
            Assert.Equal(180m, entry.Grams);
            Assert.Equal(108m, entry.Kcal);
            Assert.Equal(60m, entry.KcalPer100g);
            Assert.Null(entry.KcalPerPortion);

            // The seeded per-portion food keeps its weight; the existing per-100 g entry keeps null per-portion snapshots.
            var food = await db.Foods.AsNoTracking().SingleAsync(f => f.Name == "Teriyaki bowl");
            Assert.Equal(200m, food.StandardPortionGrams);
        }

        // A per-portion food with no weight is accepted by the migrated schema (the old check constraint is gone).
        await using (var db = CreateContext(file))
        {
            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = """
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Soup', 'soup', NULL, 0, 'PerPortion', 150, 6, 4, 20, NULL, 'Manual', 0, NULL,
                    0, '2026-11-01 08:00:00', '2026-11-01 08:00:00');
                """;
            await command.ExecuteNonQueryAsync();

            var soup = await db.Foods.AsNoTracking().SingleAsync(f => f.Name == "Soup");
            Assert.Null(soup.StandardPortionGrams);
            Assert.Equal(NutritionBasis.PerPortion, soup.Basis);
        }
    }

    [Fact]
    public async Task QuickEntriesMigrationKeepsExistingEntriesAsFoodEntriesAndAllowsQuickEntries()
    {
        var file = Path.Combine(_folder, "calcalc.db");
        var entryId = Guid.Parse("0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d");

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("PortionOnlyFoods");
            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = """
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Yogurt', 'yogurt', NULL, 0, 'Per100g', 60, 4, 2, 6, NULL, 'Manual', 1, '2026-11-01 08:00:00',
                    0, '2026-11-01 08:00:00', '2026-11-01 08:00:00');
                INSERT INTO Entries (Id, Date, LoggedAt, FoodId, FoodName, Grams, PortionFraction, KcalPer100g, ProteinPer100g,
                    FatPer100g, CarbsPer100g, Kcal, Protein, Fat, Carbs)
                VALUES ('0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D', '2026-11-01', '2026-11-01 08:00:00', 1, 'Yogurt',
                    180, NULL, 60, 4, 2, 6, 108, 7.2, 3.6, 10.8);
                """;
            await command.ExecuteNonQueryAsync();
        }

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync();

            var existing = await db.Entries.AsNoTracking().SingleAsync(e => e.Id == entryId);
            Assert.Equal(EntryKind.Food, existing.Kind);
            Assert.Equal(1, existing.FoodId);
            Assert.Equal("Yogurt", existing.FoodName);
            Assert.Equal(180m, existing.Grams);
            Assert.Equal(108m, existing.Kcal);
            Assert.Null(existing.Note);

            db.Entries.Add(new Entry
            {
                Id = Guid.NewGuid(),
                Date = new DateOnly(2026, 11, 1),
                LoggedAt = DateTime.UtcNow,
                Kind = EntryKind.Quick,
                FoodName = "",
                Note = "Lunch at work",
                Kcal = 650m,
                Protein = 27.6m,
                Fat = 4.6m,
                Carbs = 52.9m,
            });
            await db.SaveChangesAsync();
        }

        await using (var db = CreateContext(file))
        {
            var rows = (await db.Entries.AsNoTracking().ToListAsync()).OrderBy(e => e.Kcal).ToList();
            Assert.Equal([EntryKind.Food, EntryKind.Quick], rows.Select(e => e.Kind));
            Assert.Null(rows[1].FoodId);
            Assert.Equal("Lunch at work", rows[1].Note);
            Assert.Equal(1, (await db.Foods.AsNoTracking().SingleAsync()).UseCount);
        }
    }
}
