using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Kernel = AK0.CalCalcCore.Kernel;

namespace CalCalc.Server.Tests;

public sealed class CalorieGoalTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private const string Path = "/api/calorie-goal";
    private const string Monday = "2026-12-07";

    [Fact]
    public void GoalRules()
    {
        Assert.True(Kernel.ValidWeeklyKcal(0.1m));
        Assert.True(Kernel.ValidWeeklyKcal(70000m));
        var start = new DateOnly(2026, 12, 7).DayNumber;
        Assert.True(Kernel.ValidGoalStart(start));
        Assert.False(Kernel.ValidGoalStart(start + 6));
        Assert.False(Kernel.GoalActive(start, start - 1));
        Assert.True(Kernel.GoalActive(start, start));
        // Valid tenths divided by seven cannot tie; exercise the rounding boundary directly.
        Assert.Equal(1.3m, Kernel.GoalBalance(8.75m, start, start, 0m).PlannedKcal);
        Assert.Equal(0m, Kernel.GoalBalance(700m, start, start, 100m).DeltaKcal);
    }

    [Theory]
    [InlineData(0, Monday, "weeklyKcal")]
    [InlineData(-1, Monday, "weeklyKcal")]
    [InlineData(70000.1, Monday, "weeklyKcal")]
    [InlineData(1.01, Monday, "weeklyKcal")]
    [InlineData("100", Monday, "weeklyKcal")]
    [InlineData(null, Monday, "weeklyKcal")]
    [InlineData(100, null, "startDate")]
    [InlineData(100, true, "startDate")]
    [InlineData(100, "2026-12-08", "startDate")]
    [InlineData(100, "2026-12-7", "startDate")]
    public async Task RejectsInvalidField(object? weeklyKcal, object? startDate, string field)
    {
        using var client = factory.CreateClient();
        using var response = await client.PutAsJsonAsync(Path, new { weeklyKcal, startDate });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.True((await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").TryGetProperty(field, out _));
    }

    private static async Task SetAsync(HttpClient client, decimal weeklyKcal)
    {
        using var response = await client.PutAsJsonAsync(Path, new { weeklyKcal, startDate = Monday });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var goal = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("goal");
        Assert.Equal(weeklyKcal, goal.GetProperty("weeklyKcal").GetDecimal());
        Assert.Equal(Monday, goal.GetProperty("startDate").GetString());
    }

    private static async Task<JsonElement> BalanceAsync(HttpClient client, string date) =>
        (await Api.GetJsonAsync(client, $"/api/days/{date}")).GetProperty("calorieGoal");

    private static async Task<Guid> LogAsync(HttpClient client, string date, decimal kcal)
    {
        var id = Guid.NewGuid();
        using var response = await client.PostAsJsonAsync("/api/entries", new { id, date, quick = new { kcal } });
        response.EnsureSuccessStatusCode();
        return id;
    }

    [Fact]
    public async Task CumulativeBalanceIsPersonalAndClearable()
    {
        using var owner = factory.CreateClient();
        const string end = "2026-12-21";
        await SetAsync(owner, 70000m);
        await SetAsync(owner, 1000m);
        Assert.Equal(JsonValueKind.Null, (await BalanceAsync(owner, "2026-12-06")).ValueKind);
        await LogAsync(owner, "2026-12-06", 99m);
        await LogAsync(owner, Monday, 300m);
        await LogAsync(owner, end, 200.5m);
        await LogAsync(owner, "2026-12-22", 99m);
        var deleted = await LogAsync(owner, "2026-12-14", 99m);
        (await owner.DeleteAsync($"/api/entries/{deleted}")).EnsureSuccessStatusCode();

        var username = Api.Token();
        const string password = "user-password-123!";
        (await owner.PostAsJsonAsync("/api/admin/users", new { username, password, isAdmin = false })).EnsureSuccessStatusCode();
        using var member = await factory.LoginAsync(username, password);
        Assert.Equal(JsonValueKind.Null, (await Api.GetJsonAsync(member, Path)).GetProperty("goal").ValueKind);
        await SetAsync(member, 0.1m);
        Assert.Equal(0m, (await BalanceAsync(member, end)).GetProperty("actualKcal").GetDecimal());
        await LogAsync(member, end, 10m);
        var balance = await BalanceAsync(owner, end);
        Assert.Equal(15, balance.GetProperty("daysElapsed").GetInt32());
        Assert.Equal(2142.9m, balance.GetProperty("plannedKcal").GetDecimal());
        Assert.Equal(500.5m, balance.GetProperty("actualKcal").GetDecimal());
        Assert.Equal(-1642.4m, balance.GetProperty("deltaKcal").GetDecimal());
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync(Path)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync(Path)).StatusCode);
        Assert.Equal(JsonValueKind.Null, (await BalanceAsync(owner, end)).ValueKind);
        Assert.Equal(0.1m, (await Api.GetJsonAsync(member, Path)).GetProperty("goal").GetProperty("weeklyKcal").GetDecimal());
    }
}
