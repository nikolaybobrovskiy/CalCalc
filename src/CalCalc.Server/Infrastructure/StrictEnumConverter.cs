using System.Text.Json;
using System.Text.Json.Serialization;

namespace CalCalc.Server.Infrastructure;

/// <summary>
/// Enums as strings. Reading accepts exactly one member name (any case); numbers, numeric
/// strings and comma-separated combinations are rejected, so a value that does not exist
/// becomes a field error. <c>JsonStringEnumConverter</c> accepts "Manual, Label".
/// </summary>
public sealed class StrictEnumConverterFactory : JsonConverterFactory
{
    public override bool CanConvert(Type typeToConvert)
    {
        ArgumentNullException.ThrowIfNull(typeToConvert);
        return typeToConvert.IsEnum;
    }

    public override JsonConverter CreateConverter(Type typeToConvert, JsonSerializerOptions options) =>
        (JsonConverter)Activator.CreateInstance(typeof(StrictEnumConverter<>).MakeGenericType(typeToConvert))!;

    private sealed class StrictEnumConverter<T> : JsonConverter<T>
        where T : struct, Enum
    {
        public override T Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            if (reader.TokenType == JsonTokenType.String)
            {
                var text = reader.GetString();
                foreach (var name in Enum.GetNames<T>())
                {
                    if (string.Equals(name, text, StringComparison.OrdinalIgnoreCase))
                    {
                        return Enum.Parse<T>(name);
                    }
                }
            }

            throw new JsonException($"Not a valid {typeof(T).Name} value.");
        }

        public override void Write(Utf8JsonWriter writer, T value, JsonSerializerOptions options)
        {
            ArgumentNullException.ThrowIfNull(writer);
            writer.WriteStringValue(Enum.GetName(value) ?? throw new JsonException($"Not a valid {typeof(T).Name} value."));
        }
    }
}
