using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Infrastructure;

namespace CalCalc.Server.Features.Manufacturers;

public sealed record ManufacturerView(int Id, string Name)
{
    public static ManufacturerView From(Manufacturer manufacturer)
    {
        ArgumentNullException.ThrowIfNull(manufacturer);
        return new ManufacturerView(manufacturer.Id, manufacturer.Name);
    }
}

/// <summary>Manufacturer create and rename body.</summary>
public sealed record ManufacturerInput(string? Name)
{
    /// <summary>Name required, at most 200 characters after trimming (the same limit as food names).</summary>
    public void Validate(ValidationErrors errors) =>
        InputRules.Name(errors, "name", Name, InputRules.MaxFoodNameLength);
}
