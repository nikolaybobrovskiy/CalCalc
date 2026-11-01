using CalCalc.Server.Domain;

namespace CalCalc.Server.Tests;

public sealed class SearchTextTests
{
    [Theory]
    [InlineData("Ёжик  в Тумане ", "ежик в тумане")]
    [InlineData("Greek Yogurt", "greek yogurt")]
    [InlineData("  Творог\t5%  ", "творог 5%")]
    [InlineData("Grow Food", "grow food")]
    public void Normalize(string text, string expected)
    {
        Assert.Equal(expected, SearchText.Normalize(text));
    }
}
