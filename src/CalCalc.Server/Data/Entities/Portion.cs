namespace CalCalc.Server.Data.Entities;

/// <summary>An extra named amount for a food, for example "slice" = 30 g.</summary>
public class Portion
{
    public int Id { get; set; }

    public int FoodId { get; set; }

    public Food? Food { get; set; }

    public string Name { get; set; } = "";

    public decimal Grams { get; set; }
}
