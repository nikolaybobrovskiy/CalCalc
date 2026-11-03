namespace CalCalc.Server.Data.Entities;

/// <summary>Where the nutrition values of a food came from. Stored as a string.</summary>
public enum FoodSource
{
    Manual,
    Label,
    Estimate,

    /// <summary>Prefilled from an Open Food Facts lookup by barcode and confirmed by the user.</summary>
    OpenFoodFacts,
}
