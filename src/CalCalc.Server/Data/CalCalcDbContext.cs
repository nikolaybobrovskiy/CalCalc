using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Data;

public class CalCalcDbContext(DbContextOptions<CalCalcDbContext> options, IHttpContextAccessor? httpContextAccessor = null) : DbContext(options)
{
    /// <summary>Stored nutrition values and grams have 1 decimal place.</summary>
    private const int Precision = 18;

    // Direct, explicitly constructed database contexts support migrations and test seeding.
    // HTTP scopes never default to the owner: missing authentication means Guid.Empty.
    public Guid CurrentUserId => httpContextAccessor?.HttpContext is { } context
        ? (context.User.Identity?.IsAuthenticated == true && Guid.TryParse(context.User.FindFirst(System.Security.Claims.ClaimTypes.NameIdentifier)?.Value, out var id) ? id : Guid.Empty)
        : AppUser.LegacyOwnerId;
    private const int Scale = 1;

    /// <summary>The partial unique index on <c>Foods.Barcode</c> (foods that are not archived).</summary>
    public const string BarcodeIndexName = "IX_Foods_Barcode";

    // Deliberately bypass both filters only for a boolean ownership collision check; never load private content.
    public Task<bool> IsForeignEntryAsync(Guid id, CancellationToken cancellationToken) =>
        Entries.IgnoreQueryFilters().AnyAsync(e => e.Id == id && e.UserId != CurrentUserId, cancellationToken);

    public DbSet<AppUser> Users => Set<AppUser>();

    public DbSet<Food> Foods => Set<Food>();

    public DbSet<Manufacturer> Manufacturers => Set<Manufacturer>();

    public DbSet<Portion> Portions => Set<Portion>();

    public DbSet<FoodUserState> FoodUserStates => Set<FoodUserState>();

    public DbSet<Entry> Entries => Set<Entry>();

    public DbSet<SyncCounter> SyncCounters => Set<SyncCounter>();

    public DbSet<SyncOp> SyncOps => Set<SyncOp>();

    /// <summary>
    /// False (the default) makes <c>SaveChanges</c> stamp <c>EditedAt</c> and <c>ArrivedAt</c> with the
    /// server time on every added or changed food, manufacturer and entry, as the older endpoints
    /// need. The sync push sets it to true and writes both times itself.
    /// </summary>
    public bool KeepEditTimes { get; set; }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);

        modelBuilder.HasDbFunction(typeof(SqlFunctions).GetMethod(nameof(SqlFunctions.Instr))!)
            .HasName("instr")
            .IsBuiltIn();

        // Decimals use EF's default SQLite mapping (TEXT through a value converter).
        modelBuilder.Entity<Food>(food =>
        {
            food.ToTable(t => HasTriggers(t, SyncTriggers.FoodsInsert, SyncTriggers.FoodsUpdate));
            food.Property(f => f.Name).IsRequired();
            food.Property(f => f.SearchName).IsRequired();
            food.Property(f => f.Basis).HasConversion<string>();
            food.Property(f => f.Source).HasConversion<string>();
            food.Property(f => f.Kcal).HasPrecision(Precision, Scale);
            food.Property(f => f.Protein).HasPrecision(Precision, Scale);
            food.Property(f => f.Fat).HasPrecision(Precision, Scale);
            food.Property(f => f.Carbs).HasPrecision(Precision, Scale);
            food.Property(f => f.StandardPortionGrams).HasPrecision(Precision, Scale);
            food.HasIndex(f => f.SearchName);
            food.HasIndex(f => f.Uid).IsUnique();
            food.HasIndex(f => f.ChangeSeq);
            food.Property(f => f.Barcode).HasMaxLength(Barcode.MaxLength);
            // A safety net under the write checks: two foods that are not archived can't share a barcode.
            food.HasIndex(f => f.Barcode)
                .IsUnique()
                .HasDatabaseName(BarcodeIndexName)
                .HasFilter("\"Barcode\" IS NOT NULL AND \"IsArchived\" = 0");
            ChangeSeqByTrigger(food.Property(f => f.ChangeSeq));
            food.HasOne(f => f.Manufacturer)
                .WithMany()
                .HasForeignKey(f => f.ManufacturerId)
                .OnDelete(DeleteBehavior.Restrict);
            food.HasMany(f => f.Portions)
                .WithOne(p => p.Food)
                .HasForeignKey(p => p.FoodId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<Manufacturer>(manufacturer =>
        {
            manufacturer.ToTable(t => HasTriggers(t, SyncTriggers.ManufacturersInsert, SyncTriggers.ManufacturersUpdate));
            manufacturer.Property(m => m.Name).IsRequired();
            manufacturer.Property(m => m.SearchName).IsRequired();
            manufacturer.HasIndex(m => m.SearchName).IsUnique();
            manufacturer.HasIndex(m => m.Uid).IsUnique();
            manufacturer.HasIndex(m => m.ChangeSeq);
            ChangeSeqByTrigger(manufacturer.Property(m => m.ChangeSeq));
        });

        modelBuilder.Entity<Portion>(portion =>
        {
            portion.ToTable(t => HasTriggers(t, SyncTriggers.PortionsInsert, SyncTriggers.PortionsUpdate, SyncTriggers.PortionsDelete));
            portion.Property(p => p.Name).IsRequired();
            portion.Property(p => p.Grams).HasPrecision(Precision, Scale);
            portion.HasIndex(p => p.Uid).IsUnique();
        });

        modelBuilder.Entity<Entry>(entry =>
        {
            entry.ToTable(t => HasTriggers(t, SyncTriggers.EntriesInsert, SyncTriggers.EntriesUpdate));
            entry.Property(e => e.Id).ValueGeneratedNever();
            entry.Property(e => e.FoodName).IsRequired();
            entry.Property(e => e.Kind).HasConversion<string>().HasDefaultValue(EntryKind.Food);
            entry.Property(e => e.Grams).HasPrecision(Precision, Scale);
            // PortionFraction keeps no scale: item 16a limits it to 0 < f ≤ 10 but not to 1 decimal.
            entry.Property(e => e.KcalPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.ProteinPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.FatPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.CarbsPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.KcalPerPortion).HasPrecision(Precision, Scale);
            entry.Property(e => e.ProteinPerPortion).HasPrecision(Precision, Scale);
            entry.Property(e => e.FatPerPortion).HasPrecision(Precision, Scale);
            entry.Property(e => e.CarbsPerPortion).HasPrecision(Precision, Scale);
            entry.Property(e => e.Kcal).HasPrecision(Precision, Scale);
            entry.Property(e => e.Protein).HasPrecision(Precision, Scale);
            entry.Property(e => e.Fat).HasPrecision(Precision, Scale);
            entry.Property(e => e.Carbs).HasPrecision(Precision, Scale);
            entry.HasIndex(e => e.Date);
            entry.HasIndex(e => e.ChangeSeq);
            ChangeSeqByTrigger(entry.Property(e => e.ChangeSeq));
            // A deleted entry is a tombstone kept for sync; only the sync code reads it (IgnoreQueryFilters).
            entry.HasQueryFilter("Deleted", e => e.DeletedAt == null);
            entry.HasQueryFilter("Tenant", e => e.UserId == CurrentUserId);
            entry.Property(e => e.UserId).HasDefaultValue(AppUser.LegacyOwnerId);
            entry.HasOne<AppUser>().WithMany().HasForeignKey(e => e.UserId).OnDelete(DeleteBehavior.Restrict);
            entry.HasOne(e => e.Food)
                .WithMany()
                .HasForeignKey(e => e.FoodId)
                .OnDelete(DeleteBehavior.Restrict);
        });

        modelBuilder.Entity<FoodUserState>(state =>
        {
            state.ToTable(t => HasTriggers(t, SyncTriggers.FoodStatesInsert, SyncTriggers.FoodStatesUpdate));
            state.HasKey(s => new { s.UserId, s.FoodId });
            state.HasIndex(s => s.ChangeSeq);
            state.HasIndex(s => s.FoodId);
            ChangeSeqByTrigger(state.Property(s => s.ChangeSeq));
            // A user only ever sees their own favourites and counters, whatever the query asks for.
            state.HasQueryFilter(s => s.UserId == CurrentUserId);
            state.HasOne<AppUser>().WithMany().HasForeignKey(s => s.UserId).OnDelete(DeleteBehavior.Restrict);
            state.HasOne(s => s.Food).WithMany(f => f.UserStates).HasForeignKey(s => s.FoodId).OnDelete(DeleteBehavior.Cascade);
        });

        modelBuilder.Entity<AppUser>(user =>
        {
            user.Property(u => u.Id).ValueGeneratedNever();
            user.Property(u => u.Username).HasMaxLength(64);
            user.Property(u => u.NormalizedUsername).HasMaxLength(64);
            user.HasIndex(u => u.NormalizedUsername).IsUnique();
            user.HasData(new AppUser { Id = AppUser.LegacyOwnerId, Username = "legacy-owner-uninitialized", NormalizedUsername = "LEGACY-OWNER-UNINITIALIZED", SecurityStamp = "uninitialized", IsAdmin = true });
        });

        modelBuilder.Entity<SyncCounter>(counter =>
        {
            counter.Property(c => c.Id).ValueGeneratedNever();
            counter.HasData(new SyncCounter { Id = SyncCounter.SingleId, Value = 0 });
        });

        modelBuilder.Entity<SyncOp>(op =>
        {
            op.HasKey(o => new { o.UserId, o.OpId });
            op.HasQueryFilter(o => o.UserId == CurrentUserId);
            op.Property(o => o.UserId).HasDefaultValue(AppUser.LegacyOwnerId);
            op.HasOne<AppUser>().WithMany().HasForeignKey(o => o.UserId).OnDelete(DeleteBehavior.Restrict);
            op.Property(o => o.OpId).ValueGeneratedNever();
            op.Property(o => o.Result).IsRequired();
        });
    }

    /// <summary>Declares the database triggers of a table (see <see cref="SyncTriggers"/>).</summary>
    private static void HasTriggers<T>(Microsoft.EntityFrameworkCore.Metadata.Builders.TableBuilder<T> table, params string[] names)
        where T : class
    {
        foreach (var name in names)
        {
            table.HasTrigger(name);
        }
    }

    /// <summary>
    /// <c>ChangeSeq</c> is written only by the triggers in <see cref="SyncTriggers"/>: EF leaves it
    /// out of inserts and updates and reads the new value back after saving.
    /// </summary>
    private static void ChangeSeqByTrigger(Microsoft.EntityFrameworkCore.Metadata.Builders.PropertyBuilder<long> property)
    {
        property.HasDefaultValue(0L).ValueGeneratedOnAddOrUpdate();
        property.Metadata.SetBeforeSaveBehavior(Microsoft.EntityFrameworkCore.Metadata.PropertySaveBehavior.Ignore);
        property.Metadata.SetAfterSaveBehavior(Microsoft.EntityFrameworkCore.Metadata.PropertySaveBehavior.Ignore);
    }

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        Stamp();
        return base.SaveChanges(acceptAllChangesOnSuccess);
    }

    public override Task<int> SaveChangesAsync(bool acceptAllChangesOnSuccess, CancellationToken cancellationToken = default)
    {
        Stamp();
        return base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);
    }

    /// <summary>
    /// Sets food timestamps and recomputes <c>SearchName</c> from <c>Name</c> on added or changed
    /// rows. Gives new foods, manufacturers and portions a <c>Uid</c> when they have none. Unless
    /// <see cref="KeepEditTimes"/> is set, stamps <c>EditedAt</c> and <c>ArrivedAt</c> with the server
    /// time on added or changed foods, manufacturers and entries; a portion change counts as a
    /// change of its food, because sync sends a food together with its portions.
    /// </summary>
    private void Stamp()
    {
        foreach (var row in ChangeTracker.Entries<Entry>())
        {
            if (row.State == EntityState.Added) row.Entity.UserId = CurrentUserId;
            if (row.State is EntityState.Added or EntityState.Modified or EntityState.Deleted
                && (CurrentUserId == Guid.Empty || row.Entity.UserId != CurrentUserId
                    || (row.State != EntityState.Added && row.Property(e => e.UserId).OriginalValue != CurrentUserId)))
                throw new InvalidOperationException("Entry ownership violation.");
        }
        foreach (var row in ChangeTracker.Entries<SyncOp>())
        {
            if (row.State == EntityState.Added) row.Entity.UserId = CurrentUserId;
            if (row.State is EntityState.Added or EntityState.Modified or EntityState.Deleted
                && (CurrentUserId == Guid.Empty || row.Entity.UserId != CurrentUserId
                    || (row.State != EntityState.Added && row.Property(e => e.UserId).OriginalValue != CurrentUserId)))
                throw new InvalidOperationException("Sync operation ownership violation.");
        }
        foreach (var row in ChangeTracker.Entries<FoodUserState>())
        {
            if (row.State == EntityState.Added) row.Entity.UserId = CurrentUserId;
            if (row.State is EntityState.Added or EntityState.Modified or EntityState.Deleted
                && (CurrentUserId == Guid.Empty || row.Entity.UserId != CurrentUserId
                    || (row.State != EntityState.Added && row.Property(e => e.UserId).OriginalValue != CurrentUserId)))
                throw new InvalidOperationException("Food state ownership violation.");
        }
        var now = DateTime.UtcNow;

        foreach (var row in ChangeTracker.Entries<Portion>().ToList())
        {
            if (row.State is EntityState.Added && row.Entity.Uid == Guid.Empty)
            {
                row.Entity.Uid = Guid.NewGuid();
            }

            if (!KeepEditTimes && row.State is EntityState.Added or EntityState.Modified or EntityState.Deleted)
            {
                var food = row.Entity.Food
                    ?? ChangeTracker.Entries<Food>().Select(f => f.Entity).FirstOrDefault(f => f.Id == row.Entity.FoodId);
                if (food is not null)
                {
                    SetEditTimes(Entry(food), now);
                }
            }
        }

        foreach (var row in ChangeTracker.Entries<Food>())
        {
            if (row.State is EntityState.Added)
            {
                row.Entity.CreatedAt = now;
                NewUid(row.Entity.Uid, uid => row.Entity.Uid = uid);
            }

            if (row.State is EntityState.Added or EntityState.Modified)
            {
                row.Entity.UpdatedAt = now;
                row.Entity.SearchName = SearchText.Normalize(row.Entity.Name);
                StampEditTimes(row, now);
            }
        }

        foreach (var row in ChangeTracker.Entries<Manufacturer>())
        {
            if (row.State is EntityState.Added)
            {
                NewUid(row.Entity.Uid, uid => row.Entity.Uid = uid);
            }

            if (row.State is EntityState.Added or EntityState.Modified)
            {
                row.Entity.SearchName = SearchText.Normalize(row.Entity.Name);
                StampEditTimes(row, now);
            }
        }

        foreach (var row in ChangeTracker.Entries<Entry>())
        {
            if (row.State is EntityState.Added or EntityState.Modified)
            {
                StampEditTimes(row, now);
            }
        }
    }

    private static void NewUid(Guid current, Action<Guid> set)
    {
        if (current == Guid.Empty)
        {
            set(Guid.NewGuid());
        }
    }

    private void StampEditTimes<T>(Microsoft.EntityFrameworkCore.ChangeTracking.EntityEntry<T> row, DateTime now)
        where T : class
    {
        if (!KeepEditTimes)
        {
            SetEditTimes(row, now);
        }
    }

    private static void SetEditTimes<T>(Microsoft.EntityFrameworkCore.ChangeTracking.EntityEntry<T> row, DateTime now)
        where T : class
    {
        row.Property<DateTime>(nameof(Food.EditedAt)).CurrentValue = now;
        row.Property<DateTime>(nameof(Food.ArrivedAt)).CurrentValue = now;
    }
}
