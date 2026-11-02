namespace CalCalc.Server.Data.Entities;

/// <summary>How an entry got its values. Stored as a string.</summary>
public enum EntryKind
{
    /// <summary>Computed from a food and an amount; keeps a snapshot of the food.</summary>
    Food,

    /// <summary>Kcal and macros typed in directly; no food, grams or portion.</summary>
    Quick,
}
