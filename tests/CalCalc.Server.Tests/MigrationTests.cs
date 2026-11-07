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
                INSERT INTO Foods (Name, SearchName, ManufacturerId, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Soup', 'soup', NULL, 'PerPortion', 150, 6, 4, 20, NULL, 'Manual',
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
            Assert.Equal(1, (await db.FoodUserStates.AsNoTracking().SingleAsync()).UseCount);
        }
    }

    [Fact]
    public async Task OfflineSyncMigrationGivesExistingRowsUidsEditTimesAndChangeNumbers()
    {
        var file = Path.Combine(_folder, "calcalc.db");

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("QuickEntries");
            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = """
                INSERT INTO Manufacturers (Name, SearchName, IsArchived) VALUES ('Danone', 'danone', 0);
                INSERT INTO Manufacturers (Name, SearchName, IsArchived) VALUES ('Valio', 'valio', 1);
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Yogurt', 'yogurt', 1, 1, 'Per100g', 60, 4, 2, 6, NULL, 'Manual', 2, '2026-11-01 08:00:00',
                    0, '2026-10-20 08:00:00', '2026-10-25 09:30:00');
                INSERT INTO Foods (Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat, Carbs,
                    StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('Bread', 'bread', NULL, 0, 'Per100g', 250, 8, 3, 48, NULL, 'Manual', 0, NULL,
                    0, '2026-10-20 08:00:00', '2026-10-20 08:00:00');
                INSERT INTO Portions (FoodId, Name, Grams) VALUES (2, 'slice', 30);
                INSERT INTO Portions (FoodId, Name, Grams) VALUES (2, 'loaf', 400);
                INSERT INTO Entries (Id, Date, LoggedAt, Kind, FoodId, FoodName, Grams, PortionFraction, KcalPer100g,
                    ProteinPer100g, FatPer100g, CarbsPer100g, Kcal, Protein, Fat, Carbs)
                VALUES ('6F1C2C3E-8D4B-4A51-9A49-1A2B3C4D5E6F', '2026-11-01', '2026-11-01 08:00:00', 'Food', 1, 'Yogurt',
                    180, NULL, 60, 4, 2, 6, 108, 7.2, 3.6, 10.8);
                INSERT INTO Entries (Id, Date, LoggedAt, Kind, FoodId, FoodName, Note, Kcal, Protein, Fat, Carbs)
                VALUES ('0A1B2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D', '2026-11-01', '2026-11-01 13:00:00', 'Quick', NULL, '',
                    'Lunch at work', 650, 27.6, 4.6, 52.9);
                """;
            await command.ExecuteNonQueryAsync();
        }

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync();

            var manufacturers = await db.Manufacturers.AsNoTracking().OrderBy(m => m.Id).ToListAsync();
            var foods = await db.Foods.AsNoTracking().OrderBy(f => f.Id).ToListAsync();
            var portions = await db.Portions.AsNoTracking().OrderBy(p => p.Id).ToListAsync();
            var entries = await db.Entries.AsNoTracking().OrderBy(e => e.LoggedAt).ToListAsync();

            // Every row has its own non-empty Uid, readable as a Guid (upper-case text, like EF writes).
            var uids = manufacturers.Select(m => m.Uid).Concat(foods.Select(f => f.Uid)).Concat(portions.Select(p => p.Uid)).ToList();
            Assert.Equal(6, uids.Count);
            Assert.DoesNotContain(Guid.Empty, uids);
            Assert.Equal(uids.Count, uids.Distinct().Count());
            Assert.All(uids, uid => Assert.Equal(4, uid.Version));

            // Existing values are kept; edit times come from the best known timestamps.
            Assert.Equal(["Danone", "Valio"], manufacturers.Select(m => m.Name));
            Assert.True(manufacturers[1].IsArchived);
            Assert.Equal(new DateTime(2026, 10, 25, 9, 30, 0), foods[0].EditedAt);
            Assert.Equal(2, (await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.FoodId == foods[0].Id)).UseCount);
            Assert.Equal(new DateTime(2026, 11, 1, 8, 0, 0), entries[0].EditedAt);
            Assert.Equal(108m, entries[0].Kcal);
            Assert.Equal(EntryKind.Quick, entries[1].Kind);
            Assert.All(entries, e => Assert.Null(e.DeletedAt));
            Assert.All(manufacturers, m => Assert.NotEqual(default, m.EditedAt));

            // Every food, manufacturer and entry has its own change number, and the counter is at the highest.
            var numbers = manufacturers.Select(m => m.ChangeSeq).Concat(foods.Select(f => f.ChangeSeq)).Concat(entries.Select(e => e.ChangeSeq)).ToList();
            Assert.DoesNotContain(0L, numbers);
            Assert.Equal(numbers.Count, numbers.Distinct().Count());
            var counter = (await db.SyncCounters.AsNoTracking().SingleAsync()).Value;
            Assert.Equal(numbers.Max(), counter);

            // After the migration, changes get new, higher numbers through the triggers.
            var bread = await db.Foods.Include(f => f.Portions).SingleAsync(f => f.Name == "Bread");
            bread.Portions.RemoveAll(p => p.Name == "loaf");
            await db.SaveChangesAsync();
            var yogurt = await db.Foods.SingleAsync(f => f.Name == "Yogurt");
            yogurt.Kcal = 61;
            await db.SaveChangesAsync();

            var after = await db.Foods.AsNoTracking().OrderBy(f => f.Id).ToListAsync();
            Assert.True(after[1].ChangeSeq > counter);
            Assert.True(after[0].ChangeSeq > after[1].ChangeSeq);
            Assert.Equal(after[0].ChangeSeq, (await db.SyncCounters.AsNoTracking().SingleAsync()).Value);
        }
    }

    [Fact]
    public async Task BarcodesMigrationKeepsFoodsWithNullBarcodesAndTheirChangeNumbers()
    {
        var file = Path.Combine(_folder, "calcalc.db");

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("OfflineSync");
            await using var connection = (SqliteConnection)db.Database.GetDbConnection();
            await connection.OpenAsync();
            var command = connection.CreateCommand();
            command.CommandText = """
                INSERT INTO Foods (Uid, EditedAt, ArrivedAt, Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat,
                    Carbs, StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('8B0E3C1A-2F4D-4E6B-9A7C-1D2E3F4A5B6C', '2026-11-02 08:00:00', '2026-11-02 08:00:00', 'Kefir 2.5%', 'kefir 2.5%',
                    NULL, 1, 'Per100g', 53, 2.9, 2.5, 4, NULL, 'Manual', 3, '2026-11-02 08:00:00', 0,
                    '2026-11-01 08:00:00', '2026-11-02 08:00:00');
                INSERT INTO Foods (Uid, EditedAt, ArrivedAt, Name, SearchName, ManufacturerId, IsFavorite, Basis, Kcal, Protein, Fat,
                    Carbs, StandardPortionGrams, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt)
                VALUES ('1C2D3E4F-5A6B-4C7D-8E9F-0A1B2C3D4E5F', '2026-11-02 09:00:00', '2026-11-02 09:00:00', 'Rye bread', 'rye bread',
                    NULL, 0, 'Per100g', 210, 6.5, 1.2, 41, NULL, 'Label', 0, NULL, 1,
                    '2026-11-01 09:00:00', '2026-11-02 09:00:00');
                """;
            await command.ExecuteNonQueryAsync();
        }

        List<(string Name, long ChangeSeq)> before;
        long counterBefore;
        await using (var db = CreateContext(file))
        {
            before = (await db.Database.SqlQueryRaw<SeqRow>("SELECT Name, ChangeSeq FROM Foods ORDER BY Id").ToListAsync())
                .Select(r => (r.Name, r.ChangeSeq)).ToList();
            counterBefore = await db.Database.SqlQueryRaw<long>("SELECT Value AS \"Value\" FROM SyncCounters").SingleAsync();
        }

        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync();

            var foods = await db.Foods.AsNoTracking().OrderBy(f => f.Id).ToListAsync();
            Assert.All(foods, f => Assert.Null(f.Barcode));
            Assert.Equal(before, foods.Select(f => (f.Name, f.ChangeSeq)));
            Assert.Equal(counterBefore, (await db.SyncCounters.AsNoTracking().SingleAsync()).Value);
            Assert.Equal(53m, foods[0].Kcal);
            var kept = await db.FoodUserStates.AsNoTracking().SingleAsync(s => s.FoodId == foods[0].Id);
            Assert.Equal(3, kept.UseCount);
            Assert.True(kept.IsFavorite);
            Assert.True(foods[1].IsArchived);
            Assert.Equal(FoodSource.Label, foods[1].Source);

            // The new column takes part in sync: a barcode change gets a new change number.
            var kefir = await db.Foods.SingleAsync(f => f.Name == "Kefir 2.5%");
            kefir.Barcode = "4600605012345";
            await db.SaveChangesAsync();
            var changed = await db.Foods.AsNoTracking().SingleAsync(f => f.Name == "Kefir 2.5%");
            Assert.True(changed.ChangeSeq > counterBefore);
        }
    }

    [Fact]
    public async Task MultiUserUpgradeKeepsActiveDeletedEntriesAndOperationResultsWithOwnerAndTriggers()
    {
        var file = Path.Combine(_folder, "multi-user.db");
        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("Barcodes");
            await db.Database.ExecuteSqlRawAsync("""
                INSERT INTO Entries (Id, Date, LoggedAt, Kind, FoodName, Note, Kcal, Protein, Fat, Carbs, EditedAt, ArrivedAt, DeletedAt)
                VALUES ('11111111-1111-4111-8111-111111111111', '2026-11-01', '2026-11-01 08:00:00', 'Quick', '', 'kept-active', 123, 1, 2, 3, '2026-11-01 08:00:00', '2026-11-01 08:00:00', NULL),
                       ('22222222-2222-4222-8222-222222222222', '2026-11-01', '2026-11-01 09:00:00', 'Quick', '', 'kept-deleted', 456, 4, 5, 6, '2026-11-01 09:00:00', '2026-11-01 09:00:00', '2026-11-01 10:00:00');
                INSERT INTO SyncOps (OpId, ArrivedAt, Result)
                VALUES ('33333333-3333-4333-8333-333333333333', '2026-11-01 08:00:00', '{{"status":"Applied"}}');
                """);
        }
        await using (var db = CreateContext(file))
        {
            var before = await db.Database.SqlQueryRaw<long>("SELECT Value AS Value FROM SyncCounters").SingleAsync();
            await db.Database.MigrateAsync();
            Assert.False(db.Database.HasPendingModelChanges());
            var owner = await db.Users.SingleAsync();
            Assert.Equal(AppUser.LegacyOwnerId, owner.Id);
            Assert.Null(owner.PasswordHash);
            var entries = await db.Entries.IgnoreQueryFilters().OrderBy(e => e.Note).ToListAsync();
            Assert.Equal(["kept-active", "kept-deleted"], entries.Select(e => e.Note));
            Assert.All(entries, e => Assert.Equal(owner.Id, e.UserId));
            Assert.Null(entries[0].DeletedAt);
            Assert.NotNull(entries[1].DeletedAt);
            Assert.Equal(456m, entries[1].Kcal);
            Assert.Equal(before, (await db.SyncCounters.SingleAsync()).Value);
            var op = await db.SyncOps.SingleAsync();
            Assert.Equal(owner.Id, op.UserId);
            Assert.Equal("{\"status\":\"Applied\"}", op.Result);
            entries[0].Note = "updated-after-migration";
            await db.SaveChangesAsync();
            var updated = await db.Entries.AsNoTracking().SingleAsync();
            Assert.True(updated.ChangeSeq > before);
            db.Entries.Add(new Entry { Id = Guid.NewGuid(), Kind = EntryKind.Quick, Date = new DateOnly(2026, 11, 2), Note = "insert-after-migration" });
            await db.SaveChangesAsync();
            Assert.True((await db.SyncCounters.AsNoTracking().SingleAsync()).Value > updated.ChangeSeq);
            var triggers = await db.Database.SqlQueryRaw<string>("SELECT name AS Value FROM sqlite_master WHERE type = 'trigger'").ToListAsync();
            Assert.Equal(11, triggers.Count);
        }
    }

    [Fact]
    public async Task PerUserFoodStateMigrationGivesTheLegacyOwnerTheSharedValuesAndNobodyElseAnything()
    {
        var file = Path.Combine(_folder, "per-user-state.db");
        await using (var db = CreateContext(file))
        {
            await db.Database.MigrateAsync("PrivateSyncOps");
            await db.Database.ExecuteSqlRawAsync("""
                INSERT INTO Users (Id, Username, NormalizedUsername, SecurityStamp, IsAdmin, IsEnabled)
                VALUES ('A0000000-0000-4000-8000-000000000002', 'masha', 'MASHA', 'stamp', 0, 1);
                INSERT INTO Foods (Name, SearchName, Uid, IsFavorite, Basis, Kcal, Protein, Fat, Carbs, Source, UseCount, LastUsedAt, IsArchived, CreatedAt, UpdatedAt, EditedAt, ArrivedAt)
                VALUES ('Творог 5%', 'творог 5%', 'B0000000-0000-4000-8000-000000000001', 1, 'Per100g', 121, 17, 5, 3, 'Manual', 7, '2026-11-05 08:30:00', 0, '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00'),
                       ('Гречка варёная', 'гречка варёная', 'B0000000-0000-4000-8000-000000000002', 0, 'Per100g', 110, 4, 1, 21, 'Manual', 3, '2026-11-04 13:00:00', 0, '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00'),
                       ('Хлеб бородинский', 'хлеб бородинский', 'B0000000-0000-4000-8000-000000000003', 1, 'Per100g', 208, 6.8, 1.3, 40, 'Manual', 0, NULL, 0, '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00'),
                       ('Рис отварной', 'рис отварной', 'B0000000-0000-4000-8000-000000000004', 0, 'Per100g', 130, 2.7, 0.3, 28, 'Manual', 0, NULL, 0, '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00', '2026-10-20 08:00:00');
                """);
        }

        await using (var db = CreateContext(file))
        {
            var counter = await db.Database.SqlQueryRaw<long>("SELECT Value AS Value FROM SyncCounters").SingleAsync();
            var foodSeqs = await db.Database.SqlQueryRaw<long>("SELECT ChangeSeq AS Value FROM Foods ORDER BY Id").ToListAsync();
            await db.Database.MigrateAsync();
            Assert.False(db.Database.HasPendingModelChanges());

            var states = await db.Database.SqlQueryRaw<StateRow>("""
                SELECT s.UserId AS UserId, f.Name AS Name, s.IsFavorite AS IsFavorite, s.UseCount AS UseCount, s.LastUsedAt AS LastUsedAt
                FROM FoodUserStates s JOIN Foods f ON f.Id = s.FoodId ORDER BY f.Id
                """).ToListAsync();
            Assert.Equal(["Творог 5%", "Гречка варёная", "Хлеб бородинский"], states.Select(s => s.Name));
            Assert.All(states, s => Assert.Equal(AppUser.LegacyOwnerId.ToString().ToUpperInvariant(), s.UserId.ToUpperInvariant()));
            Assert.Equal([true, false, true], states.Select(s => s.IsFavorite));
            Assert.Equal([7, 3, 0], states.Select(s => s.UseCount));
            Assert.Equal(["2026-11-05 08:30:00", "2026-11-04 13:00:00", null], states.Select(s => s.LastUsedAt));

            // The shared catalogue keeps its change numbers (the move is not an edit of the foods),
            // the old shared columns are gone, and the triggers of Foods still number new changes.
            Assert.Equal(foodSeqs, await db.Database.SqlQueryRaw<long>("SELECT ChangeSeq AS Value FROM Foods ORDER BY Id").ToListAsync());
            var columns = await db.Database.SqlQueryRaw<string>("SELECT name AS Value FROM pragma_table_info('Foods')").ToListAsync();
            Assert.DoesNotContain("IsFavorite", columns);
            Assert.DoesNotContain("UseCount", columns);
            Assert.DoesNotContain("LastUsedAt", columns);
            // The move is not a change: no change numbers were handed out, and the new triggers number the next one.
            Assert.Equal(counter, await db.Database.SqlQueryRaw<long>("SELECT Value AS Value FROM SyncCounters").SingleAsync());
            Assert.All(await db.Database.SqlQueryRaw<long>("SELECT ChangeSeq AS Value FROM FoodUserStates").ToListAsync(), seq => Assert.Equal(0, seq));
            await db.Database.ExecuteSqlRawAsync("UPDATE FoodUserStates SET UseCount = UseCount + 1 WHERE FoodId = 1");
            Assert.True(await db.Database.SqlQueryRaw<long>("SELECT ChangeSeq AS Value FROM FoodUserStates WHERE FoodId = 1").SingleAsync() > counter);
            await db.Database.ExecuteSqlRawAsync("UPDATE FoodUserStates SET UseCount = UseCount - 1 WHERE FoodId = 1");

            var rice = await db.Foods.SingleAsync(f => f.Name == "Рис отварной");
            var before = rice.ChangeSeq;
            rice.Kcal = 131;
            await db.SaveChangesAsync();
            Assert.True((await db.Foods.AsNoTracking().SingleAsync(f => f.Id == rice.Id)).ChangeSeq > before);
            db.Foods.Add(new Food { Name = "Овсянка на воде", Basis = NutritionBasis.Per100g, Kcal = 49, Protein = 1.5m, Fat = 1, Carbs = 8.3m, Source = FoodSource.Manual });
            await db.SaveChangesAsync();
            var triggers = await db.Database.SqlQueryRaw<string>("SELECT name AS Value FROM sqlite_master WHERE type = 'trigger' ORDER BY name").ToListAsync();
            Assert.Contains("Foods_ChangeSeq_Insert", triggers);
            Assert.Contains("Foods_ChangeSeq_Update", triggers);
            Assert.Contains("FoodUserStates_ChangeSeq_Insert", triggers);
            Assert.Contains("FoodUserStates_ChangeSeq_Update", triggers);
            Assert.Equal(0, await db.Database.SqlQueryRaw<int>("SELECT COUNT(*) AS Value FROM FoodUserStates WHERE UserId <> '4CA1CA1C-0000-4000-8000-000000000001'").SingleAsync());
        }
    }

    private sealed record StateRow(string UserId, string Name, bool IsFavorite, int UseCount, string? LastUsedAt);

    private sealed record SeqRow(string Name, long ChangeSeq);
}
