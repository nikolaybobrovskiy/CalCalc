namespace CalCalc.Server.Data.Entities;

public class AppUser
{
    public static readonly Guid LegacyOwnerId = Guid.Parse("4ca1ca1c-0000-4000-8000-000000000001");
    public Guid Id { get; set; }
    public string Username { get; set; } = "";
    public string NormalizedUsername { get; set; } = "";
    public string? PasswordHash { get; set; }
    public string SecurityStamp { get; set; } = "";
    public bool IsAdmin { get; set; }
    public bool IsEnabled { get; set; } = true;
    public decimal? GoalMonKcal { get; set; }
    public decimal? GoalTueKcal { get; set; }
    public decimal? GoalWedKcal { get; set; }
    public decimal? GoalThuKcal { get; set; }
    public decimal? GoalFriKcal { get; set; }
    public decimal? GoalSatKcal { get; set; }
    public decimal? GoalSunKcal { get; set; }
    public DateOnly? GoalStartDate { get; set; }
}
