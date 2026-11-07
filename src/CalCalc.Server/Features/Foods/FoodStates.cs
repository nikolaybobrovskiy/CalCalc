using CalCalc.Server.Data;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Features.Foods;

/// <summary>
/// Writes the calling user's own state of a shared food (<see cref="Data.Entities.FoodUserState"/>):
/// the favourite flag and the usage counters. Each write is one SQL upsert, so parallel requests
/// for the same user and food each count and a user's row is created on first use. The triggers of
/// the table give every write a change number, so the user's next sync pull carries the food.
/// </summary>
public static class FoodStates
{
    /// <summary>Stored as the edit time of a row that has only usage so far: any favourite change is newer.</summary>
    private static readonly DateTime Never = DateTime.MinValue;

    /// <summary>
    /// Sets the calling user's favourite flag unless a newer change (by edit time, then arrival) is
    /// already stored for this user and food. Returns true when this change is now the stored one.
    /// </summary>
    public static async Task<bool> SetFavoriteAsync(
        CalCalcDbContext db, int foodId, bool favorite, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(db);
        var user = RequireUser(db);

        var rows = await db.Database.ExecuteSqlAsync(
            $"""
            INSERT INTO "FoodUserStates" ("UserId", "FoodId", "IsFavorite", "FavoriteEditedAt", "FavoriteArrivedAt", "UseCount", "LastUsedAt", "ChangeSeq")
            VALUES ({user}, {foodId}, {favorite}, {editedAt}, {arrivedAt}, 0, NULL, 0)
            ON CONFLICT ("UserId", "FoodId") DO UPDATE SET
                "IsFavorite" = excluded."IsFavorite",
                "FavoriteEditedAt" = excluded."FavoriteEditedAt",
                "FavoriteArrivedAt" = excluded."FavoriteArrivedAt"
            WHERE excluded."FavoriteEditedAt" > "FoodUserStates"."FavoriteEditedAt"
                OR (excluded."FavoriteEditedAt" = "FoodUserStates"."FavoriteEditedAt"
                    AND excluded."FavoriteArrivedAt" >= "FoodUserStates"."FavoriteArrivedAt")
            """,
            cancellationToken);
        return rows > 0;
    }

    /// <summary>Sets the calling user's favourite flag now (the REST endpoints: server time decides).</summary>
    public static Task<bool> SetFavoriteNowAsync(CalCalcDbContext db, int foodId, bool favorite, CancellationToken cancellationToken)
    {
        var now = DateTime.UtcNow;
        return SetFavoriteAsync(db, foodId, favorite, now, now, cancellationToken);
    }

    /// <summary>
    /// Counts one more use of the food for the calling user. The last-use time never moves back when
    /// a request that started earlier commits later.
    /// </summary>
    public static async Task RecordUseAsync(CalCalcDbContext db, int foodId, DateTime usedAt, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(db);
        var user = RequireUser(db);

        await db.Database.ExecuteSqlAsync(
            $"""
            INSERT INTO "FoodUserStates" ("UserId", "FoodId", "IsFavorite", "FavoriteEditedAt", "FavoriteArrivedAt", "UseCount", "LastUsedAt", "ChangeSeq")
            VALUES ({user}, {foodId}, 0, {Never}, {Never}, 1, {usedAt}, 0)
            ON CONFLICT ("UserId", "FoodId") DO UPDATE SET
                "UseCount" = "UseCount" + 1,
                "LastUsedAt" = CASE
                    WHEN "FoodUserStates"."LastUsedAt" IS NULL OR "FoodUserStates"."LastUsedAt" < excluded."LastUsedAt"
                        THEN excluded."LastUsedAt"
                    ELSE "FoodUserStates"."LastUsedAt" END
            """,
            cancellationToken);
    }

    private static Guid RequireUser(CalCalcDbContext db)
    {
        var user = db.CurrentUserId;
        return user == Guid.Empty ? throw new InvalidOperationException("Food state ownership violation.") : user;
    }
}
