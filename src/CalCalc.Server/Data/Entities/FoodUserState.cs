namespace CalCalc.Server.Data.Entities;

/// <summary>
/// What one user keeps about a shared food: the favourite flag and the usage counters that rank
/// search. There is at most one row per user and food, and a user's queries only see their own
/// (query filter); a missing row means "not a favourite, never used".
/// </summary>
public class FoodUserState
{
    public Guid UserId { get; set; } = AppUser.LegacyOwnerId;

    public int FoodId { get; set; }

    public Food? Food { get; set; }

    public bool IsFavorite { get; set; }

    /// <summary>Device edit time (UTC) of the favourite change stored now; decides last-change-wins per user and food.</summary>
    public DateTime FavoriteEditedAt { get; set; }

    /// <summary>Server time (UTC) when that favourite change arrived; breaks a tie of equal edit times.</summary>
    public DateTime FavoriteArrivedAt { get; set; }

    /// <summary>Number of entries this user logged for the food; used for ranking.</summary>
    public int UseCount { get; set; }

    /// <summary>When this user last logged the food (UTC); used for ranking.</summary>
    public DateTime? LastUsedAt { get; set; }

    /// <summary>Position in the server change sequence; set by database triggers on every change. Never written by EF.</summary>
    public long ChangeSeq { get; set; }
}
