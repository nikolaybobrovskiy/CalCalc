namespace CalCalc.Server.Data;

/// <summary>
/// Names of the database triggers that keep the sync change sequence. They are created by the
/// <c>OfflineSync</c> migration and declared on the model, so EF does not rely on SQL
/// <c>RETURNING</c> for these tables.
/// <para>
/// Each insert or update of a food, manufacturer or entry raises the single
/// <c>SyncCounters</c> row by one and copies the new value into the row's <c>ChangeSeq</c>.
/// SQLite runs one write transaction at a time, so numbers are handed out in commit order and a
/// reader never sees a gap that a later commit fills. A portion change updates its food the
/// same way, because sync sends a food together with its portions.
/// </para>
/// </summary>
public static class SyncTriggers
{
    public const string FoodsInsert = "Foods_ChangeSeq_Insert";
    public const string FoodsUpdate = "Foods_ChangeSeq_Update";
    public const string ManufacturersInsert = "Manufacturers_ChangeSeq_Insert";
    public const string ManufacturersUpdate = "Manufacturers_ChangeSeq_Update";
    public const string EntriesInsert = "Entries_ChangeSeq_Insert";
    public const string EntriesUpdate = "Entries_ChangeSeq_Update";
    public const string FoodStatesInsert = "FoodUserStates_ChangeSeq_Insert";
    public const string FoodStatesUpdate = "FoodUserStates_ChangeSeq_Update";
    public const string PortionsInsert = "Portions_Food_Insert";
    public const string PortionsUpdate = "Portions_Food_Update";
    public const string PortionsDelete = "Portions_Food_Delete";
}
