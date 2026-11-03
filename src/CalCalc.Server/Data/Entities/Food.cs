namespace CalCalc.Server.Data.Entities;

/// <summary>Anything the user can log. Foods are never deleted, only archived.</summary>
public class Food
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

    /// <summary>Display name as typed.</summary>
    public string Name { get; set; } = "";

    /// <summary><see cref="Name"/> normalised by <c>SearchText.Normalize</c>; set on save.</summary>
    public string SearchName { get; set; } = "";

    /// <summary>Optional producer or delivery service; null for home-made or generic foods.</summary>
    public int? ManufacturerId { get; set; }

    public Manufacturer? Manufacturer { get; set; }

    public bool IsFavorite { get; set; }

    public NutritionBasis Basis { get; set; }

    /// <summary>Kcal as printed, for <see cref="Basis"/>.</summary>
    public decimal Kcal { get; set; }

    public decimal Protein { get; set; }

    public decimal Fat { get; set; }

    public decimal Carbs { get; set; }

    /// <summary>Weight of the standard portion. Optional; a per-portion food may have none.</summary>
    public decimal? StandardPortionGrams { get; set; }

    public FoodSource Source { get; set; }

    /// <summary>
    /// Optional product barcode, normalised by <c>Barcode.Normalize</c> (8 or 13 digits). At most one
    /// per food; unique among foods that are not archived.
    /// </summary>
    public string? Barcode { get; set; }

    /// <summary>Number of logged entries; used for ranking.</summary>
    public int UseCount { get; set; }

    /// <summary>When an entry for this food was last logged (UTC); used for ranking.</summary>
    public DateTime? LastUsedAt { get; set; }

    /// <summary>Hidden from search but kept for the entries that reference it.</summary>
    public bool IsArchived { get; set; }

    /// <summary>UTC; set on save.</summary>
    public DateTime CreatedAt { get; set; }

    /// <summary>UTC; set on save.</summary>
    public DateTime UpdatedAt { get; set; }

    /// <summary>Extra named amounts ("slice").</summary>
    public List<Portion> Portions { get; set; } = [];
}
