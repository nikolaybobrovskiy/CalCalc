namespace CalCalc.Server.Data.Entities;

/// <summary>A producer or delivery service. Never deleted while foods reference it, only archived.</summary>
public class Manufacturer
{
    public int Id { get; set; }

    /// <summary>Client-generated id used by sync. Unique.</summary>
    public Guid Uid { get; set; }

    /// <summary>Position in the server change sequence; set by database triggers on every change. Never written by EF.</summary>
    public long ChangeSeq { get; set; }

    /// <summary>Client edit time (UTC) of the change that is stored now; decides last-change-wins.</summary>
    public DateTime EditedAt { get; set; }

    /// <summary>Server time (UTC) when that change arrived; breaks a tie of equal edit times.</summary>
    public DateTime ArrivedAt { get; set; }

    /// <summary>Display name ("Danone", "Grow Food").</summary>
    public string Name { get; set; } = "";

    /// <summary><see cref="Name"/> normalised by <c>SearchText.Normalize</c>; set on save; unique.</summary>
    public string SearchName { get; set; } = "";

    /// <summary>Hidden from pickers.</summary>
    public bool IsArchived { get; set; }
}
