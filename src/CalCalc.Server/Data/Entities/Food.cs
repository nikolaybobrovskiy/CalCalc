namespace CalCalc.Server.Data.Entities;

/// <summary>Anything the user can log. Foods are never deleted, only archived.</summary>
public class Food
{
    public int Id { get; set; }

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

    /// <summary>Weight of the standard portion; required when <see cref="Basis"/> is <c>PerPortion</c>.</summary>
    public decimal? StandardPortionGrams { get; set; }

    public FoodSource Source { get; set; }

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
