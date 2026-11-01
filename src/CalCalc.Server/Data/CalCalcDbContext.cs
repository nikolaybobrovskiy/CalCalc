using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Data;

public class CalCalcDbContext(DbContextOptions<CalCalcDbContext> options) : DbContext(options)
{
    /// <summary>Stored nutrition values and grams have 1 decimal place.</summary>
    private const int Precision = 18;
    private const int Scale = 1;

    public DbSet<Food> Foods => Set<Food>();

    public DbSet<Manufacturer> Manufacturers => Set<Manufacturer>();

    public DbSet<Portion> Portions => Set<Portion>();

    public DbSet<Entry> Entries => Set<Entry>();

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);

        modelBuilder.HasDbFunction(typeof(SqlFunctions).GetMethod(nameof(SqlFunctions.Instr))!)
            .HasName("instr")
            .IsBuiltIn();

        // Decimals use EF's default SQLite mapping (TEXT through a value converter).
        modelBuilder.Entity<Food>(food =>
        {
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
            food.HasOne(f => f.Manufacturer)
                .WithMany()
                .HasForeignKey(f => f.ManufacturerId)
                .OnDelete(DeleteBehavior.Restrict);
            food.HasMany(f => f.Portions)
                .WithOne(p => p.Food)
                .HasForeignKey(p => p.FoodId)
                .OnDelete(DeleteBehavior.Cascade);

            // Basis <> 'PerPortion' OR StandardPortionGrams > 0. The value is TEXT, so it is
            // cast before comparing (a text comparison would accept '0.0'), and NULL is ruled
            // out explicitly because a CHECK that evaluates to NULL passes.
            food.ToTable(t => t.HasCheckConstraint(
                "CK_Foods_StandardPortionGrams",
                "\"Basis\" <> 'PerPortion' OR (\"StandardPortionGrams\" IS NOT NULL AND CAST(\"StandardPortionGrams\" AS REAL) > 0)"));
        });

        modelBuilder.Entity<Manufacturer>(manufacturer =>
        {
            manufacturer.Property(m => m.Name).IsRequired();
            manufacturer.Property(m => m.SearchName).IsRequired();
            manufacturer.HasIndex(m => m.SearchName).IsUnique();
        });

        modelBuilder.Entity<Portion>(portion =>
        {
            portion.Property(p => p.Name).IsRequired();
            portion.Property(p => p.Grams).HasPrecision(Precision, Scale);
        });

        modelBuilder.Entity<Entry>(entry =>
        {
            entry.Property(e => e.Id).ValueGeneratedNever();
            entry.Property(e => e.FoodName).IsRequired();
            entry.Property(e => e.Grams).HasPrecision(Precision, Scale);
            // PortionFraction keeps no scale: item 16a limits it to 0 < f ≤ 10 but not to 1 decimal.
            entry.Property(e => e.KcalPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.ProteinPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.FatPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.CarbsPer100g).HasPrecision(Precision, Scale);
            entry.Property(e => e.Kcal).HasPrecision(Precision, Scale);
            entry.Property(e => e.Protein).HasPrecision(Precision, Scale);
            entry.Property(e => e.Fat).HasPrecision(Precision, Scale);
            entry.Property(e => e.Carbs).HasPrecision(Precision, Scale);
            entry.HasIndex(e => e.Date);
            entry.HasOne(e => e.Food)
                .WithMany()
                .HasForeignKey(e => e.FoodId)
                .OnDelete(DeleteBehavior.Restrict);
        });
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

    /// <summary>Sets food timestamps and recomputes <c>SearchName</c> from <c>Name</c> on added or changed rows.</summary>
    private void Stamp()
    {
        var now = DateTime.UtcNow;

        foreach (var row in ChangeTracker.Entries<Food>())
        {
            if (row.State is EntityState.Added)
            {
                row.Entity.CreatedAt = now;
            }

            if (row.State is EntityState.Added or EntityState.Modified)
            {
                row.Entity.UpdatedAt = now;
                row.Entity.SearchName = SearchText.Normalize(row.Entity.Name);
            }
        }

        foreach (var row in ChangeTracker.Entries<Manufacturer>())
        {
            if (row.State is EntityState.Added or EntityState.Modified)
            {
                row.Entity.SearchName = SearchText.Normalize(row.Entity.Name);
            }
        }
    }
}
