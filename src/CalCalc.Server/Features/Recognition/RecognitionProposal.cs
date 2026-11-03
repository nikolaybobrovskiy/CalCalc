using System.Text.Json.Serialization;
using CalCalc.Server.Data.Entities;

namespace CalCalc.Server.Features.Recognition;

/// <summary>
/// What the model read from a label (Technical Plan, proposal schema). For
/// <c>kind: "unreadable"</c> only <see cref="Reason"/> is kept and the other fields are null.
/// </summary>
public sealed record RecognitionProposal(
    string Kind,
    string? Name,
    NutritionBasis? Basis,
    decimal? Kcal,
    decimal? Protein,
    decimal? Fat,
    decimal? Carbs,
    decimal? PortionGrams,
    string? Manufacturer,
    string? Composition,
    string? Reason)
{
    public const string LabelKind = "label";
    public const string UnreadableKind = "unreadable";

    [JsonIgnore]
    public bool IsUnreadable => Kind == UnreadableKind;
}
