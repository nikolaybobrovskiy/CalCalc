using System.Security.Claims;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;

namespace CalCalc.Server.Tests;

public sealed class DbOwnershipTests(TestAppFactory factory) : IClassFixture<TestAppFactory>
{
    private sealed class Accessor : IHttpContextAccessor
    {
        public HttpContext? HttpContext { get; set; }
    }

    private CalCalcDbContext Context(Guid? userId, bool authenticated = true)
    {
        _ = factory.Services;
        var context = new DefaultHttpContext();
        if (userId is { } id)
            context.User = new ClaimsPrincipal(new ClaimsIdentity([new Claim(ClaimTypes.NameIdentifier, id.ToString())], authenticated ? "fixture" : null));
        return new CalCalcDbContext(new DbContextOptionsBuilder<CalCalcDbContext>()
            .UseSqlite($"Data Source={Path.Combine(factory.DataFolder, "calcalc.db")}").Options, new Accessor { HttpContext = context });
    }

    [Fact]
    public async Task SyncOperationOwnershipIsServerStampedAndCannotBeChangedAcrossUsers()
    {
        var memberId = Guid.NewGuid();
        await using (var db = Context(AppUser.LegacyOwnerId))
        {
            db.Users.Add(new AppUser { Id = memberId, Username = Api.Token(), NormalizedUsername = Api.Token() });
            await db.SaveChangesAsync();
        }
        var opId = Guid.NewGuid();
        await using (var db = Context(memberId))
        {
            var op = new SyncOp { OpId = opId, UserId = AppUser.LegacyOwnerId, Result = "own-result" };
            db.SyncOps.Add(op);
            await db.SaveChangesAsync();
            Assert.Equal(memberId, op.UserId);
        }
        await using (var db = Context(AppUser.LegacyOwnerId))
        {
            Assert.False(await db.SyncOps.AnyAsync(o => o.OpId == opId));
            var foreign = await db.SyncOps.IgnoreQueryFilters().SingleAsync(o => o.OpId == opId);
            foreign.Result = "must-not-write";
            await Assert.ThrowsAsync<InvalidOperationException>(() => db.SaveChangesAsync());
        }
    }

    [Fact]
    public void UnauthenticatedClaimsCannotSelectOwner()
    {
        using var db = Context(AppUser.LegacyOwnerId, authenticated: false);
        Assert.Equal(Guid.Empty, db.CurrentUserId);
    }

    [Fact]
    public async Task AnonymousHttpContextCannotReadOrWritePrivateRows()
    {
        await using var db = Context(null);
        Assert.Equal(Guid.Empty, db.CurrentUserId);
        Assert.Empty(await db.Entries.ToListAsync());
        Assert.Empty(await db.SyncOps.ToListAsync());
        db.SyncOps.Add(new SyncOp { OpId = Guid.NewGuid() });
        await Assert.ThrowsAsync<InvalidOperationException>(() => db.SaveChangesAsync());
        db.ChangeTracker.Clear();
        db.Entries.Add(new Entry { Id = Guid.NewGuid(), Kind = EntryKind.Quick });
        await Assert.ThrowsAsync<InvalidOperationException>(() => db.SaveChangesAsync());
    }
}
