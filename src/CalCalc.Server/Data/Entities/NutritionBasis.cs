namespace CalCalc.Server.Data.Entities;

/// <summary>What the printed nutrition values of a food refer to. Stored as a string.</summary>
public enum NutritionBasis
{
    /// <summary>Values are per 100 g.</summary>
    Per100g,

    /// <summary>Values are per standard portion of <c>StandardPortionGrams</c>.</summary>
    PerPortion,
}
