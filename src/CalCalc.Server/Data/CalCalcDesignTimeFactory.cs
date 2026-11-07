using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Design;

namespace CalCalc.Server.Data;

/// <summary>Migration tooling never starts the host or opens the configured production database.</summary>
public sealed class CalCalcDesignTimeFactory : IDesignTimeDbContextFactory<CalCalcDbContext>
{
    public CalCalcDbContext CreateDbContext(string[] args) => new(new DbContextOptionsBuilder<CalCalcDbContext>().UseSqlite("Data Source=:memory:").Options);
}
