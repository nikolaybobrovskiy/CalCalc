using CalCalc.Server.Domain;

namespace CalCalc.Server.Tests;

/// <summary>Barcode normalisation and search readings (design item 64).</summary>
public sealed class BarcodeTests
{
    [Theory]
    [InlineData("4600605012345")]
    [InlineData("4600 6050 12345")]
    [InlineData("4600-605-012345")]
    public void Ean13IsKeptAndSpacesAndHyphensAreRemoved(string text)
    {
        var result = Barcode.Normalize(text);

        Assert.True(result.IsValid);
        Assert.Equal("4600605012345", result.Code);
    }

    [Fact]
    public void UpcAIsStoredAsItsEan13Form() =>
        Assert.Equal("0036000291452", Barcode.Normalize("036000291452").Code);

    [Fact]
    public void Ean8IsKept() =>
        Assert.Equal("96385074", Barcode.Normalize("96385074").Code);

    [Fact]
    public void WrongCheckDigitIsACheckDigitError()
    {
        var result = Barcode.Normalize("4600605012346");

        Assert.Null(result.Code);
        Assert.Equal(BarcodeError.CheckDigit, result.Error);
        Assert.Equal("Barcode check digit doesn't match: check the digits", result.Message);
    }

    [Theory]
    [InlineData("46006050123")]
    [InlineData("46006a5012345")]
    public void WrongLengthOrNonDigitsIsALengthError(string text)
    {
        var result = Barcode.Normalize(text);

        Assert.Null(result.Code);
        Assert.Equal(BarcodeError.Length, result.Error);
        Assert.Equal("Barcode must be 8, 12 or 13 digits", result.Message);
    }

    [Fact]
    public void TypedUpcEIsExpandedWhenItIsNotAValidEan8() =>
        Assert.Equal("0042100005264", Barcode.Normalize("04252614").Code);

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void BlankIsNoBarcode(string? text)
    {
        var result = Barcode.Normalize(text);

        Assert.True(result.IsValid);
        Assert.Null(result.Code);
    }

    [Fact]
    public void QueryCodesGiveTheNormalisedCodeForABarcodeQuery()
    {
        Assert.Equal(["4600605012345"], Barcode.QueryCodes("4600 605 012345"));
        Assert.Equal(["0036000291452"], Barcode.QueryCodes("036000291452"));
        Assert.Equal(["0042100005264"], Barcode.QueryCodes("04252614"));
    }

    [Fact]
    public void QueryCodesGiveBothReadingsOfEightDigitsWhenBothAreValid()
    {
        // 01234565 is a valid EAN-8 and a valid UPC-E (expanding to 012345000065).
        Assert.Equal(["01234565", "0012345000065"], Barcode.QueryCodes("01234565"));
    }

    [Theory]
    [InlineData("kefir")]
    [InlineData("4600605012346")]
    [InlineData("460060501")]
    [InlineData("")]
    public void QueryCodesAreEmptyWhenTheTextIsNotABarcode(string q) =>
        Assert.Empty(Barcode.QueryCodes(q));
}
