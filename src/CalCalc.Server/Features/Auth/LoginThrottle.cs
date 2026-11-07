using CalCalc.Server.Data.Entities;
using Microsoft.AspNetCore.Identity;

namespace CalCalc.Server.Features.Auth;

/// <summary>
/// Single-process, bounded five-minute attempt budgets. Reserve before doing password work,
/// so simultaneous requests cannot bypass the limits; successful authentication refunds its
/// reservation. Unknown/disabled accounts use the same budgets and password-work path.
/// </summary>
public sealed class LoginThrottle(TimeProvider clock)
{
    private const int MaxBuckets = 4096;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(5);
    private readonly object gate = new();
    private readonly Dictionary<string, Bucket> buckets = new(StringComparer.Ordinal);
    public AppUser DummyUser { get; } = new();
    public string DummyHash { get; } = new PasswordHasher<AppUser>().HashPassword(new AppUser(), Guid.NewGuid().ToString("N"));

    public sealed class Bucket(DateTimeOffset expires)
    {
        public DateTimeOffset Expires { get; } = expires;
        public int Count { get; set; }
    }

    public bool TryBegin(string username, string address, out Bucket[] reservation)
    {
        lock (gate)
        {
            var now = clock.GetUtcNow();
            foreach (var key in buckets.Where(pair => pair.Value.Expires <= now).Select(pair => pair.Key).ToArray())
                buckets.Remove(key);
            string[] keys = ["user:" + username, "ip:" + address, "global"];
            int[] limits = [5, 20, 200];
            reservation = [];
            if (buckets.Count + keys.Count(key => !buckets.ContainsKey(key)) > MaxBuckets) return false;
            for (var i = 0; i < keys.Length; i++)
                if (buckets.TryGetValue(keys[i], out var existing) && existing.Count >= limits[i]) return false;
            reservation = keys.Select(key =>
            {
                if (!buckets.TryGetValue(key, out var bucket)) buckets.Add(key, bucket = new Bucket(now + Window));
                bucket.Count++;
                return bucket;
            }).ToArray();
            return true;
        }
    }

    public void Succeeded(Bucket[] reservation)
    {
        lock (gate)
        {
            foreach (var bucket in reservation) bucket.Count--;
            foreach (var key in buckets.Where(pair => pair.Value.Count == 0).Select(pair => pair.Key).ToArray())
                buckets.Remove(key);
        }
    }
}
