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
}
