namespace CalCalc.Server.Data;

/// <summary>SQLite built-in functions used in queries; mapped in <see cref="CalCalcDbContext"/>.</summary>
public static class SqlFunctions
{
    /// <summary>
    /// SQLite <c>instr(text, part)</c>: the 1-based position of <paramref name="part"/> in
    /// <paramref name="text"/>, or 0. Unlike <c>LIKE</c>, <c>%</c> and <c>_</c> are ordinary characters.
    /// Only for use inside EF queries.
    /// </summary>
    public static int Instr(string text, string part) =>
        throw new InvalidOperationException("Instr can only be used in database queries.");
}
