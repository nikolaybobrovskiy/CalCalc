using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Features.Foods;

namespace CalCalc.Server.Features.Sync;

// ---- pull ------------------------------------------------------------------------------------

/// <summary>
/// One page of changes after a cursor. <c>Cursor</c> is the value to send as <c>since</c> next
/// time; while <c>HasMore</c> is true, more pages follow. <c>Reset</c> is true when the sent cursor
/// was ahead of the server (for example after a backup was restored): the changes then start from
/// the beginning and the device should replace its copy. Times are UTC.
/// </summary>
public sealed record SyncPullView(
    long Cursor,
    bool HasMore,
    bool Reset,
    IReadOnlyList<ManufacturerSync> Manufacturers,
    IReadOnlyList<FoodSync> Foods,
    IReadOnlyList<EntrySync> Entries,
    IReadOnlyList<DeletedEntrySync> DeletedEntries,
    IReadOnlyList<Guid> EntriesOutsideWindow);

public sealed record ManufacturerSync(Guid Uid, string Name, bool IsArchived, DateTime EditedAt);

public sealed record PortionSync(Guid Uid, string Name, decimal Grams);

/// <summary>A food with its portions and barcode. <c>IsFavorite</c>, <c>UseCount</c> and <c>LastUsedAt</c> are the caller's own and are kept by the server.</summary>
public sealed record FoodSync(
    Guid Uid,
    string Name,
    Guid? ManufacturerUid,
    bool IsFavorite,
    NutritionBasis Basis,
    decimal Kcal,
    decimal Protein,
    decimal Fat,
    decimal Carbs,
    decimal? StandardPortionGrams,
    FoodSource Source,
    int UseCount,
    DateTime? LastUsedAt,
    bool IsArchived,
    DateTime EditedAt,
    IReadOnlyList<PortionSync> Portions,
    string? Barcode);

/// <summary>
/// An entry with the same values as <see cref="EntryView"/>, the food by <c>Uid</c>, and its times.
/// <c>FoodName</c> follows <see cref="EntryView"/>: for a quick entry it is the note or "Quick entry".
/// </summary>
public sealed record EntrySync(
    Guid Id,
    DateOnly Date,
    EntryKind Kind,
    Guid? FoodUid,
    string FoodName,
    string? Note,
    decimal? Grams,
    decimal? PortionFraction,
    decimal Kcal,
    decimal Protein,
    decimal Fat,
    decimal Carbs,
    decimal? KcalPerPortion,
    decimal? ProteinPerPortion,
    decimal? FatPerPortion,
    decimal? CarbsPerPortion,
    decimal? KcalPer100g,
    decimal? ProteinPer100g,
    decimal? FatPer100g,
    decimal? CarbsPer100g,
    DateTime LoggedAt,
    DateTime EditedAt);

/// <summary>A deleted entry (tombstone).</summary>
public sealed record DeletedEntrySync(Guid Id, DateTime DeletedAt);

// ---- push ------------------------------------------------------------------------------------

/// <summary>Push body: the operations in the order they were made on the device.</summary>
public sealed record SyncPushBody(IReadOnlyList<System.Text.Json.JsonElement?>? Ops);

public enum SyncOpType
{
    UpsertManufacturer,
    UpsertFood,
    UpsertEntry,
    DeleteEntry,

    /// <summary>The calling user's own favourite flag of a shared food; never changes the food itself.</summary>
    SetFavorite,
}

public enum SyncOpStatus
{
    /// <summary>The change is stored.</summary>
    Applied,

    /// <summary>A newer change of the item was already stored; this one changed nothing.</summary>
    Superseded,

    /// <summary>The entry is deleted; a delete wins over any edit, so this edit changed nothing.</summary>
    Deleted,

    /// <summary>Validation failed (see <c>Errors</c>); nothing changed. Not remembered, so a replay is checked again.</summary>
    Rejected,

    /// <summary>A new manufacturer had the name of an existing one; <c>MergedInto</c> is the existing one's uid.</summary>
    Merged,
}

/// <summary>
/// One operation. <c>EditedAt</c> is the device time of the change (with an offset or <c>Z</c>);
/// the payload that matches <c>Type</c> is set and the others are null.
/// </summary>
public sealed record PushOp(
    Guid? OpId,
    SyncOpType? Type,
    DateTimeOffset? EditedAt,
    ManufacturerState? Manufacturer,
    FoodState? Food,
    EntryState? Entry,
    Guid? EntryId,
    FavoriteState? Favorite = null);

/// <summary>A favourite change: the signed-in user's own flag for the food with this uid.</summary>
public sealed record FavoriteState(Guid? FoodUid, bool? IsFavorite);

/// <summary>The whole state of a manufacturer after the change.</summary>
public sealed record ManufacturerState(Guid? Uid, string? Name, bool IsArchived);

public sealed record PortionState(Guid? Uid, string? Name, decimal? Grams);

/// <summary>
/// The whole state of a food after the change, including archive, portions and barcode (the favourite flag is the caller's own and travels as <c>SetFavorite</c>; <c>IsFavorite</c> is read only from a food change that the app before per-user favourites left in its outbox).
/// A missing <c>barcode</c> is read as null, which clears it.
/// </summary>
public sealed record FoodState(
    Guid? Uid,
    string? Name,
    Guid? ManufacturerUid,
    NutritionBasis? Basis,
    decimal? Kcal,
    decimal? Protein,
    decimal? Fat,
    decimal? Carbs,
    decimal? StandardPortionGrams,
    bool IsArchived,
    FoodSource? Source,
    IReadOnlyList<PortionState?>? Portions,
    string? Barcode = null,
    bool? IsFavorite = null)
{
    /// <summary>The same values as a <see cref="FoodInput"/>, so the item 16a food rules apply unchanged.</summary>
    public FoodInput ToFoodInput() => new(
        Name,
        null,
        Basis,
        Kcal,
        Protein,
        Fat,
        Carbs,
        StandardPortionGrams,
        false,
        Source,
        Portions?.Select(p => p is null ? null! : new PortionDto(null, p.Name, p.Grams)).ToList(),
        Barcode);
}

/// <summary>
/// The whole state of an entry after the change. A food entry sends its snapshot: grams with the
/// per-100 g values, or (portion-only) a fraction with the one-portion values. A quick entry sends
/// <c>Quick</c>. The server computes the totals from these with the item 14 rounding rules.
/// </summary>
public sealed record EntryState(
    Guid? Id,
    DateOnly? Date,
    EntryKind? Kind,
    Guid? FoodUid,
    string? FoodName,
    decimal? Grams,
    decimal? PortionFraction,
    decimal? KcalPer100g,
    decimal? ProteinPer100g,
    decimal? FatPer100g,
    decimal? CarbsPer100g,
    decimal? KcalPerPortion,
    decimal? ProteinPerPortion,
    decimal? FatPerPortion,
    decimal? CarbsPerPortion,
    QuickInput? Quick);

/// <summary>The result of one operation, in the order of the request.</summary>
public sealed record PushResult(Guid? OpId, SyncOpStatus Status, Dictionary<string, string[]>? Errors, Guid? MergedInto);

public sealed record SyncPushView(IReadOnlyList<PushResult> Results);
