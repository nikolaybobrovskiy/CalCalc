namespace CalCalc.Server.Data.Entities;

/// <summary>
/// The single row (<c>Id = 1</c>) holding the last change sequence number handed out. Database
/// triggers raise it and copy it into <c>ChangeSeq</c> of the changed food, manufacturer or entry.
/// </summary>
public class SyncCounter
{
    public const int SingleId = 1;

    public int Id { get; set; }

    public long Value { get; set; }
}
