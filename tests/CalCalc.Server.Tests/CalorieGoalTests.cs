using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using AK0.CalCalcCore;
using Kernel = AK0.CalCalcCore.Kernel;

namespace CalCalc.Server.Tests;

public sealed class CalorieGoalTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private const string Path = "/api/calorie-goal";
    private const string Monday = "2026-12-07";

    private static object UniformDays(decimal value) => new
    {
        monday = value,
        tuesday = value,
        wednesday = value,
        thursday = value,
        friday = value,
        saturday = value,
        sunday = value,
    };

    [Fact]
    public void PerWeekdayGoalRulesInAk0Core()
    {
        Assert.True(Kernel.ValidDayKcal(0m));
        Assert.True(Kernel.ValidDayKcal(10000m));
        Assert.True(Kernel.ValidDayKcal(1850.5m));
        Assert.False(Kernel.ValidDayKcal(-0.1m));
        Assert.False(Kernel.ValidDayKcal(10000.1m));
        Assert.False(Kernel.ValidDayKcal(1850.55m));

        var allZero = new WeekdayPlan(0m, 0m, 0m, 0m, 0m, 0m, 0m);
        Assert.False(Kernel.ValidWeekdayPlan(allZero));

        var fastingPlan = new WeekdayPlan(1800m, 1800m, 0m, 1800m, 1800m, 2500.5m, 2299.5m);
        Assert.True(Kernel.ValidWeekdayPlan(fastingPlan));
        Assert.Equal(12000m, Kernel.WeeklyKcalTotal(fastingPlan));

        var start = new DateOnly(2026, 12, 7).DayNumber;
        Assert.True(Kernel.ValidGoalStart(start));
        Assert.False(Kernel.ValidGoalStart(start + 1));
        Assert.False(Kernel.ValidGoalStart(start + 6));
        Assert.False(Kernel.GoalActive(start, start - 1));
        Assert.True(Kernel.GoalActive(start, start));

        // Exact weekday cumulative sums: Mon=1800, Tue=3600, Wed=3600 (0 kcal), Sun=12000, next Mon=13800, 3rd Mon=25800.
        var mon1 = Kernel.GoalBalance(fastingPlan, start, start, 1500m);
        Assert.Equal(1L, mon1.DaysElapsed);
        Assert.Equal(1800m, mon1.DayKcal);
        Assert.Equal(1800m, mon1.PlannedKcal);
        Assert.Equal(-300m, mon1.DeltaKcal);

        var wed1 = Kernel.GoalBalance(fastingPlan, start, start + 2, 3600m);
        Assert.Equal(3L, wed1.DaysElapsed);
        Assert.Equal(0m, wed1.DayKcal);
        Assert.Equal(3600m, wed1.PlannedKcal);
        Assert.Equal(0m, wed1.DeltaKcal);

        var sun1 = Kernel.GoalBalance(fastingPlan, start, start + 6, 12500.5m);
        Assert.Equal(7L, sun1.DaysElapsed);
        Assert.Equal(2299.5m, sun1.DayKcal);
        Assert.Equal(12000m, sun1.PlannedKcal);
        Assert.Equal(500.5m, sun1.DeltaKcal);

        var mon3 = Kernel.GoalBalance(fastingPlan, start, start + 14, 25000m);
        Assert.Equal(15L, mon3.DaysElapsed);
        Assert.Equal(1800m, mon3.DayKcal);
        Assert.Equal(25800m, mon3.PlannedKcal);
        Assert.Equal(-800m, mon3.DeltaKcal);
    }

    [Theory]
    [InlineData(-1, "days.monday")]
    [InlineData(10000.1, "days.monday")]
    [InlineData(1.01, "days.monday")]
    [InlineData("2000", "days.monday")]
    [InlineData(null, "days.monday")]
    public async Task RejectsInvalidDayField(object? monday, string field)
    {
        using var client = factory.CreateClient();
        var body = new
        {
            days = new { monday, tuesday = 2000, wednesday = 2000, thursday = 2000, friday = 2000, saturday = 2000, sunday = 2000 },
            startDate = Monday,
        };
        using var response = await client.PutAsJsonAsync(Path, body);
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.True((await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").TryGetProperty(field, out _));
    }

    [Theory]
    [InlineData(null)]
    [InlineData(true)]
    [InlineData("2026-12-08")]
    [InlineData("2026-12-7")]
    public async Task RejectsInvalidStartDate(object? startDate)
    {
        using var client = factory.CreateClient();
        using var response = await client.PutAsJsonAsync(Path, new { days = UniformDays(2000m), startDate });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.True((await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").TryGetProperty("startDate", out _));
    }

    [Fact]
    public async Task RejectsAllZeroWeek()
    {
        using var client = factory.CreateClient();
        using var response = await client.PutAsJsonAsync(Path, new { days = UniformDays(0m), startDate = Monday });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.True((await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("errors").TryGetProperty("days", out _));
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
    public async Task PerWeekdayCumulativeBalanceIsPersonalAndClearable()
    {
        using var owner = factory.CreateClient();
        var planDays = new
        {
            monday = 1800m,
            tuesday = 1900m,
            wednesday = 0m,
            thursday = 1800m,
            friday = 2000m,
            saturday = 2500.5m,
            sunday = 2499.5m,
        };
        // Weekly sum = 12500m.
        using var put = await owner.PutAsJsonAsync(Path, new { days = planDays, startDate = Monday });
        Assert.Equal(HttpStatusCode.OK, put.StatusCode);
        var saved = (await put.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("goal");
        Assert.Equal(12500m, saved.GetProperty("weeklyKcal").GetDecimal());
        Assert.Equal(2500.5m, saved.GetProperty("days").GetProperty("saturday").GetDecimal());
        Assert.Equal(Monday, saved.GetProperty("startDate").GetString());

        Assert.Equal(JsonValueKind.Null, (await BalanceAsync(owner, "2026-12-06")).ValueKind);
        await LogAsync(owner, "2026-12-06", 500m); // before startDate
        await LogAsync(owner, Monday, 1500m);      // Mon wk1
        await LogAsync(owner, "2026-12-15", 1000.5m); // Tue wk2
        await LogAsync(owner, "2026-12-16", 999m); // Wed wk2 (future when viewing Tue wk2)
        var deleted = await LogAsync(owner, "2026-12-10", 400m);
        (await owner.DeleteAsync($"/api/entries/{deleted}")).EnsureSuccessStatusCode();

        // Separate user isolation
        var username = Api.Token();
        const string password = "user-password-123!";
        (await owner.PostAsJsonAsync("/api/admin/users", new { username, password, isAdmin = false })).EnsureSuccessStatusCode();
        using var member = await factory.LoginAsync(username, password);
        Assert.Equal(JsonValueKind.Null, (await Api.GetJsonAsync(member, Path)).GetProperty("goal").ValueKind);
        using var memberPut = await member.PutAsJsonAsync(Path, new { days = UniformDays(1000m), startDate = Monday });
        Assert.Equal(HttpStatusCode.OK, memberPut.StatusCode);
        await LogAsync(member, "2026-12-15", 500m);

        // Tue wk2 = 2026-12-15: 9 days elapsed = 1 full week (12500) + Mon (1800) + Tue (1900) = 16200 planned.
        // Owner actual = 1500 + 1000.5 = 2500.5; delta = 2500.5 - 16200 = -13699.5.
        var balance = await BalanceAsync(owner, "2026-12-15");
        Assert.Equal(9, balance.GetProperty("daysElapsed").GetInt32());
        Assert.Equal(12500m, balance.GetProperty("weeklyKcal").GetDecimal());
        Assert.Equal(1900m, balance.GetProperty("dayKcal").GetDecimal());
        Assert.Equal(16200m, balance.GetProperty("plannedKcal").GetDecimal());
        Assert.Equal(2500.5m, balance.GetProperty("actualKcal").GetDecimal());
        Assert.Equal(-13699.5m, balance.GetProperty("deltaKcal").GetDecimal());

        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync(Path)).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await owner.DeleteAsync(Path)).StatusCode);
        Assert.Equal(JsonValueKind.Null, (await BalanceAsync(owner, "2026-12-15")).ValueKind);
        Assert.Equal(7000m, (await Api.GetJsonAsync(member, Path)).GetProperty("goal").GetProperty("weeklyKcal").GetDecimal());
    }
}
