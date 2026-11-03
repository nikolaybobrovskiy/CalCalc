using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Data;

/// <summary>Recognises SQLite constraint errors raised through EF Core.</summary>
public static class DbErrors
{
    private const int SqliteConstraint = 19;
    private const int SqliteConstraintPrimaryKey = 1555;
    private const int SqliteConstraintUnique = 2067;

    /// <summary>True when the save failed on a primary key or unique index.</summary>
    public static bool IsUniqueViolation(DbUpdateException exception)
    {
        ArgumentNullException.ThrowIfNull(exception);

        return exception.InnerException is SqliteException
        {
            SqliteErrorCode: SqliteConstraint,
            SqliteExtendedErrorCode: SqliteConstraintPrimaryKey or SqliteConstraintUnique,
        };
    }

    /// <summary>
    /// True when the save failed on the barcode index (<c>IX_Foods_Barcode</c>): SQLite names the
    /// column, <c>Foods.Barcode</c>, in the message.
    /// </summary>
    public static bool IsBarcodeViolation(DbUpdateException exception)
    {
        ArgumentNullException.ThrowIfNull(exception);

        return exception.InnerException is SqliteException
        {
            SqliteErrorCode: SqliteConstraint,
            SqliteExtendedErrorCode: SqliteConstraintUnique,
        } sqlite
            && sqlite.Message.Contains("Foods.Barcode", StringComparison.Ordinal);
    }
}
