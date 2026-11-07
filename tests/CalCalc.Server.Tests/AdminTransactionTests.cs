using CalCalc.Server.Data;
using CalCalc.Server.Infrastructure;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace CalCalc.Server.Tests;

public sealed class AdminTransactionTests
{
    [Fact]
    public async Task DefaultEfTransactionReservesTheSqliteWriterBeforeAdminReads()
    {
        using var factory = new TestAppFactory();
        using var scope = factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CalCalcDbContext>();
        var storage = scope.ServiceProvider.GetRequiredService<StorageOptions>();
        using var competing = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = storage.DatabasePath,
            DefaultTimeout = 1,
        }.ToString());
        await competing.OpenAsync();

        // This is the same provider and BeginTransactionAsync call as the admin update.
        // No read/write has run in the transaction: a deferred transaction would not
        // reserve the writer yet, and the competing transaction would succeed.
        await using var transaction = await db.Database.BeginTransactionAsync();
        var error = Assert.Throws<SqliteException>(() => competing.BeginTransaction());
        Assert.Equal(5, error.SqliteErrorCode); // SQLITE_BUSY: writer already reserved.
    }
}
