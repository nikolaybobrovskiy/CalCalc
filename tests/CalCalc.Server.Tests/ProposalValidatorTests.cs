using CalCalc.Server.Data.Entities;
using CalCalc.Server.Features.Recognition;

namespace CalCalc.Server.Tests;

public sealed class ProposalValidatorTests
{
    private const string Per100gLabel = """
        {"kind":"label","name":"Творожок Danone 3.6%","basis":"Per100g","kcal":110,"protein":7.5,"fat":3.6,"carbs":11.8,
         "portionGrams":null,"manufacturer":"Danone","composition":"творог, сахар"}
        """;

    [Fact]
    public void ValidPer100gLabel()
    {
        var result = ProposalValidator.Validate(Per100gLabel);

        Assert.True(result.IsValid, result.Error);
        var proposal = result.Proposal!;
        Assert.Equal("label", proposal.Kind);
        Assert.Equal("Творожок Danone 3.6%", proposal.Name);
        Assert.Equal(NutritionBasis.Per100g, proposal.Basis);
        Assert.Equal(110m, proposal.Kcal);
        Assert.Equal(7.5m, proposal.Protein);
        Assert.Equal(3.6m, proposal.Fat);
        Assert.Equal(11.8m, proposal.Carbs);
        Assert.Null(proposal.PortionGrams);
        Assert.Equal("Danone", proposal.Manufacturer);
        Assert.Equal("творог, сахар", proposal.Composition);
    }

    [Fact]
    public void ValidPerPortionLabel()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Плов с курицей","basis":"PerPortion","kcal":520,"protein":24,"fat":18,"carbs":64,
             "portionGrams":350,"manufacturer":"Grow Food"}
            """);

        Assert.True(result.IsValid, result.Error);
        Assert.Equal(NutritionBasis.PerPortion, result.Proposal!.Basis);
        Assert.Equal(350m, result.Proposal.PortionGrams);
        Assert.Null(result.Proposal.Composition);
    }

    [Fact]
    public void PerPortionWithoutPortionGramsIsAccepted()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Плов с курицей","basis":"PerPortion","kcal":520,"protein":24,"fat":18,"carbs":64}
            """);

        Assert.True(result.IsValid);
        Assert.Equal(NutritionBasis.PerPortion, result.Proposal!.Basis);
        Assert.Null(result.Proposal.PortionGrams);
    }

    [Fact]
    public void Kcal2000Per100gIsRejected()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Масло сливочное","basis":"Per100g","kcal":2000,"protein":0.5,"fat":82.5,"carbs":0.8}
            """);

        Assert.False(result.IsValid);
        Assert.Contains("kcal", result.Error, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("```json\n{0}\n```")]
    [InlineData("```\n{0}\n```")]
    [InlineData("  \n```json\n{0}\n```\n ")]
    public void JsonInCodeFenceIsAccepted(string wrapper)
    {
        var result = ProposalValidator.Validate(wrapper.Replace("{0}", Per100gLabel, StringComparison.Ordinal));

        Assert.True(result.IsValid, result.Error);
        Assert.Equal(110m, result.Proposal!.Kcal);
    }

    [Theory]
    [InlineData("Here is the label:\n{0}")]
    [InlineData("{0}\nHope this helps.")]
    [InlineData("Here it is:\n```json\n{0}\n```")]
    public void ProseBeforeOrAfterIsRejected(string wrapper)
    {
        var result = ProposalValidator.Validate(wrapper.Replace("{0}", Per100gLabel, StringComparison.Ordinal));

        Assert.False(result.IsValid);
    }

    [Theory]
    [InlineData("{0}\n{0}")]
    [InlineData("```json\n{0}\n```\n```json\n{0}\n```")]
    public void TwoObjectsAreRejected(string wrapper)
    {
        var result = ProposalValidator.Validate(wrapper.Replace("{0}", Per100gLabel, StringComparison.Ordinal));

        Assert.False(result.IsValid);
    }

    [Fact]
    public void DuplicateKeyIsRejected()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Кефир 1%","basis":"Per100g","kcal":40,"kcal":400,"protein":3,"fat":1,"carbs":4}
            """);

        Assert.False(result.IsValid);
    }

    [Fact]
    public void UnknownFieldIsIgnored()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Кефир 1%","basis":"Per100g","kcal":40,"protein":3,"fat":1,"carbs":4,
             "barcode":"4600000000000","confidence":0.9}
            """);

        Assert.True(result.IsValid, result.Error);
        Assert.Equal(40m, result.Proposal!.Kcal);
    }

    [Fact]
    public void UnreadableWithOnlyKindIsAccepted()
    {
        var result = ProposalValidator.Validate("""{"kind":"unreadable"}""");

        Assert.True(result.IsValid, result.Error);
        Assert.True(result.Proposal!.IsUnreadable);
        Assert.Null(result.Proposal.Reason);
    }

    [Fact]
    public void UnknownKindIsRejected()
    {
        var result = ProposalValidator.Validate("""{"kind":"plate","name":"Салат"}""");

        Assert.False(result.IsValid);
    }

    [Fact]
    public void NumberAsTextIsRejected()
    {
        var result = ProposalValidator.Validate("""
            {"kind":"label","name":"Кефир 1%","basis":"Per100g","kcal":"40 kcal","protein":3,"fat":1,"carbs":4}
            """);

        Assert.False(result.IsValid);
    }
}
