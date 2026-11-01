namespace CalCalc.Server.Data.Entities;

/// <summary>A producer or delivery service. Never deleted while foods reference it, only archived.</summary>
public class Manufacturer
{
    public int Id { get; set; }

    /// <summary>Display name ("Danone", "Grow Food").</summary>
    public string Name { get; set; } = "";

    /// <summary><see cref="Name"/> normalised by <c>SearchText.Normalize</c>; set on save; unique.</summary>
    public string SearchName { get; set; } = "";

    /// <summary>Hidden from pickers.</summary>
    public bool IsArchived { get; set; }
}
