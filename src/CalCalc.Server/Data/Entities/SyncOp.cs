namespace CalCalc.Server.Data.Entities;

/// <summary>
/// A push operation that was applied or overruled, kept so a replay of the same operation id
/// returns the same result and changes nothing. Rejected operations are not kept: they changed
/// nothing, so a replay is checked again.
/// </summary>
public class SyncOp
{
    public Guid OpId { get; set; }

    public Guid UserId { get; set; } = AppUser.LegacyOwnerId;

    /// <summary>UTC.</summary>
    public DateTime ArrivedAt { get; set; }

    /// <summary>The operation result as JSON, returned again on a replay.</summary>
    public string Result { get; set; } = "";
}
