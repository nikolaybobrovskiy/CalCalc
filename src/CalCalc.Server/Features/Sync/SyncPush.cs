using System.Text.Json;
using Kernel = AK0.CalCalcCore.Kernel;
using Status = AK0.CalCalcCore.Status;
using CoreValues = AK0.CalCalcCore.NutritionValues;
using CalCalc.Server.Data;
using CalCalc.Server.Data.Entities;
using CalCalc.Server.Domain;
using CalCalc.Server.Features.Entries;
using CalCalc.Server.Features.Foods;
using CalCalc.Server.Infrastructure;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace CalCalc.Server.Features.Sync;

/// <summary>
/// <c>POST /api/sync/push</c>: applies a batch of device operations in one transaction and answers
/// one result per operation, in request order.
/// <list type="bullet">
/// <item>Order: the request order (the order the changes were made), except that an operation
/// that needs a food or manufacturer the server doesn't have yet first applies the batch's
/// upsert that creates it. So an entry may come before its new food, and an archive that comes
/// after an entry still applies after it.</item>
/// <item>Idempotent: an operation id seen before returns its stored result and changes nothing.</item>
/// <item>Last change wins per item, by the device edit time; the server arrival time breaks a tie,
/// so with equal edit times the later arrival wins. An edit time in the future counts as now.</item>
/// <item>Delete wins: once an entry is deleted, later edits of it are dropped, whatever their time.</item>
/// <item>Each operation is validated on its own; a rejected one changes nothing and does not stop the others.</item>
/// </list>
/// </summary>
public static class SyncPush
{
    public const int MaxOps = 500;

    public static async Task<IResult> PushAsync(HttpContext context, CalCalcDbContext db)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(db);
        var cancellationToken = context.RequestAborted;

        var (body, readError) = await JsonBody.ReadAsync<SyncPushBody>(context);
        if (readError is not null)
        {
            return readError;
        }

        if (body!.Ops is not { } raw)
        {
            return ApiErrors.Validation("ops", "Required.");
        }

        if (raw.Count > MaxOps)
        {
            return ApiErrors.Validation("ops", $"At most {MaxOps} operations per push.");
        }

        var options = context.RequestServices.GetRequiredService<IOptions<Microsoft.AspNetCore.Http.Json.JsonOptions>>().Value.SerializerOptions;

        var results = new PushResult?[raw.Count];
        var ops = new PushOp?[raw.Count];
        for (var i = 0; i < raw.Count; i++)
        {
            (ops[i], results[i]) = Read(raw[i], options);
        }

        var push = new Batch(db, options, ops, results);
        db.KeepEditTimes = true;
        await using (var transaction = await db.Database.BeginTransactionAsync(cancellationToken))
        {
            for (var i = 0; i < ops.Length; i++)
            {
                await push.ApplyAtAsync(i, cancellationToken);
            }

            await transaction.CommitAsync(cancellationToken);
        }

        return TypedResults.Ok(new SyncPushView(results.Select(r => r!).ToList()));
    }

    /// <summary>
    /// Reads one operation; a value that can't be read rejects only this operation. <c>editedAt</c>
    /// must name its time zone (<c>Z</c> or an offset): without one the moment is ambiguous.
    /// </summary>
    private static (PushOp? Op, PushResult? Rejected) Read(JsonElement? element, JsonSerializerOptions options)
    {
        if (element is not { ValueKind: JsonValueKind.Object } value)
        {
            return (null, Rejected(null, JsonBody.BodyKey, "An operation must be an object."));
        }

        // Property names are matched without case, as the deserializer does.
        Guid? opId = Property(value, "opId") is { ValueKind: JsonValueKind.String } id && id.TryGetGuid(out var parsed)
            ? parsed
            : null;
        if (Property(value, "editedAt") is { ValueKind: JsonValueKind.String } edited && !HasTimeZone(edited.GetString()!))
        {
            return (null, Rejected(opId, "editedAt", "Include the time zone (Z or an offset)."));
        }

        try
        {
            var op = value.Deserialize<PushOp>(options);
            return op is null ? (null, Rejected(opId, JsonBody.BodyKey, "Required.")) : (op, null);
        }
        catch (JsonException ex)
        {
            return (null, Rejected(opId, JsonBody.KeyFromPath(ex.Path), "The value is not valid."));
        }
    }

    private static JsonElement? Property(JsonElement value, string name)
    {
        foreach (var property in value.EnumerateObject())
        {
            if (string.Equals(property.Name, name, StringComparison.OrdinalIgnoreCase))
            {
                return property.Value;
            }
        }

        return null;
    }

    /// <summary>True when the time part ends with <c>Z</c> or carries a <c>+hh:mm</c> / <c>-hh:mm</c> offset.</summary>
    private static bool HasTimeZone(string text)
    {
        var t = text.IndexOf('T', StringComparison.OrdinalIgnoreCase);
        if (t < 0)
        {
            return false;
        }

        var time = text[(t + 1)..];
        return time.EndsWith('Z') || time.EndsWith('z') || time.Contains('+', StringComparison.Ordinal) || time.Contains('-', StringComparison.Ordinal);
    }

    private static PushResult Rejected(Guid? opId, string key, string message)
    {
        var errors = new ValidationErrors();
        errors.Add(key, message);
        return Rejected(opId, errors);
    }

    private static PushResult Rejected(Guid? opId, ValidationErrors errors) =>
        new(opId, SyncOpStatus.Rejected, errors.ToDictionary(), null);

    /// <summary>
    /// True when the stored change wins over an incoming one: a later edit time, or the same edit
    /// time with a later arrival.
    /// </summary>
    private static bool StoredWins(DateTime storedEditedAt, DateTime storedArrivedAt, DateTime editedAt, DateTime arrivedAt) =>
        Kernel.StoredWins(storedEditedAt.Ticks, storedArrivedAt.Ticks, editedAt.Ticks, arrivedAt.Ticks);

    /// <summary>The state of one push: its operations and results, merged manufacturer uids and the database.</summary>
    private sealed class Batch(CalCalcDbContext db, JsonSerializerOptions options, PushOp?[] ops, PushResult?[] results)
    {
        /// <summary>A new manufacturer uid merged into an existing one, for later operations of this batch.</summary>
        private readonly Dictionary<Guid, Guid> _merged = [];

        private readonly bool[] _done = new bool[ops.Length];

        /// <summary>
        /// Applies operation <paramref name="index"/> unless it is done. A food or manufacturer it
        /// refers to that the server doesn't have yet is created first from the batch's first
        /// remaining upsert of that uid, if there is one.
        /// </summary>
        public async Task ApplyAtAsync(int index, CancellationToken cancellationToken)
        {
            if (_done[index] || ops[index] is not { } op)
            {
                return;
            }

            _done[index] = true;
            if (op.Type == SyncOpType.UpsertFood && op.Food?.ManufacturerUid is { } manufacturerUid
                && !_merged.ContainsKey(manufacturerUid)
                && !await db.Manufacturers.AnyAsync(m => m.Uid == manufacturerUid, cancellationToken))
            {
                await ApplyFirstAsync(o => o.Type == SyncOpType.UpsertManufacturer && o.Manufacturer?.Uid == manufacturerUid, cancellationToken);
            }
            else if (op.Type == SyncOpType.UpsertEntry && op.Entry?.FoodUid is { } foodUid
                && !await db.Foods.AnyAsync(f => f.Uid == foodUid, cancellationToken))
            {
                await ApplyFirstAsync(o => o.Type == SyncOpType.UpsertFood && o.Food?.Uid == foodUid, cancellationToken);
            }
            else if (op.Type == SyncOpType.SetFavorite && op.Favorite?.FoodUid is { } favoriteUid
                && !await db.Foods.AnyAsync(f => f.Uid == favoriteUid, cancellationToken))
            {
                await ApplyFirstAsync(o => o.Type == SyncOpType.UpsertFood && o.Food?.Uid == favoriteUid, cancellationToken);
            }

            results[index] = await ApplyAsync(op, cancellationToken);
        }

        private async Task ApplyFirstAsync(Func<PushOp, bool> creates, CancellationToken cancellationToken)
        {
            for (var i = 0; i < ops.Length; i++)
            {
                if (!_done[i] && ops[i] is { } candidate && creates(candidate))
                {
                    await ApplyAtAsync(i, cancellationToken);
                    return;
                }
            }
        }

        private async Task<PushResult> ApplyAsync(PushOp op, CancellationToken cancellationToken)
        {
            var errors = new ValidationErrors();
            CheckOp(op, errors);
            if (errors.HasErrors)
            {
                return Rejected(op.OpId, errors);
            }

            var opId = op.OpId!.Value;
            var stored = await db.SyncOps.AsNoTracking().SingleOrDefaultAsync(o => o.OpId == opId, cancellationToken);
            if (stored is not null)
            {
                var replayed = JsonSerializer.Deserialize<PushResult>(stored.Result, options)!;
                if (replayed is { Status: SyncOpStatus.Merged, MergedInto: { } into } && op.Manufacturer?.Uid is { } mergedUid)
                {
                    // Later operations of this batch may still use the device's uid.
                    _merged[mergedUid] = into;
                }

                return replayed;
            }

            var arrivedAt = DateTime.UtcNow;
            var sent = op.EditedAt!.Value.UtcDateTime;
            var editedAt = new DateTime(Kernel.ClampEditTime(sent.Ticks, arrivedAt.Ticks), DateTimeKind.Utc);

            var result = op.Type switch
            {
                SyncOpType.UpsertManufacturer => await UpsertManufacturerAsync(opId, op.Manufacturer!, editedAt, arrivedAt, cancellationToken),
                SyncOpType.UpsertFood => await UpsertFoodAsync(opId, op.Food!, editedAt, arrivedAt, cancellationToken),
                SyncOpType.UpsertEntry => await UpsertEntryAsync(opId, op.Entry!, editedAt, arrivedAt, cancellationToken),
                SyncOpType.SetFavorite => await SetFavoriteAsync(opId, op.Favorite!, editedAt, arrivedAt, cancellationToken),
                _ => await DeleteEntryAsync(opId, op.EntryId!.Value, editedAt, arrivedAt, cancellationToken),
            };

            if (result.Status != SyncOpStatus.Rejected)
            {
                db.SyncOps.Add(new SyncOp { UserId = db.CurrentUserId, OpId = opId, ArrivedAt = arrivedAt, Result = JsonSerializer.Serialize(result, options) });
            }

            try
            {
                await db.SaveChangesAsync(cancellationToken);
                await ApplyLegacyFavoriteAsync(op, result, editedAt, arrivedAt, cancellationToken);
            }
            catch (DbUpdateException ex) when (op.Type == SyncOpType.UpsertFood && DbErrors.IsBarcodeViolation(ex))
            {
                // The check before the write missed a parallel write of the same barcode: only this
                // operation is rejected (SQLite undoes just the failed statement, not the batch).
                db.ChangeTracker.Clear();
                var foodUid = op.Food!.Uid!.Value;
                var foodId = await db.Foods.AsNoTracking().Where(f => f.Uid == foodUid).Select(f => (int?)f.Id).SingleOrDefaultAsync(cancellationToken);
                return Rejected(opId, await FoodEndpoints.BarcodeRaceErrorsAsync(
                    db, op.Food.ToFoodInput().NormalizedBarcode, foodId, "food.barcode", cancellationToken));
            }
            finally
            {
                db.ChangeTracker.Clear();
            }

            return result;
        }

        /// <summary>
        /// A food change that the app before per-user favourites queued carries the flag. It still
        /// counts, as the caller's own flag with the change's time, whether the shared food change was
        /// applied or lost to a newer catalogue edit (the flag is independent of that conflict).
        /// </summary>
        private async Task ApplyLegacyFavoriteAsync(
            PushOp op, PushResult result, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            if (op.Type != SyncOpType.UpsertFood || result.Status is not (SyncOpStatus.Applied or SyncOpStatus.Superseded) || op.Food?.IsFavorite is not { } favorite)
            {
                return;
            }

            var uid = op.Food.Uid!.Value;
            var foodId = await db.Foods.AsNoTracking().Where(f => f.Uid == uid).Select(f => (int?)f.Id).SingleOrDefaultAsync(cancellationToken);
            if (foodId is not null)
            {
                await FoodStates.SetFavoriteAsync(db, foodId.Value, favorite, editedAt, arrivedAt, cancellationToken);
            }
        }

        private static void CheckOp(PushOp op, ValidationErrors errors)
        {
            if (op.OpId is null || op.OpId == Guid.Empty)
            {
                errors.Add("opId", "Required.");
            }

            if (op.EditedAt is null)
            {
                errors.Add("editedAt", "Required.");
            }

            switch (op.Type)
            {
                case SyncOpType.UpsertManufacturer:
                    RequireId(errors, op.Manufacturer, op.Manufacturer?.Uid, "manufacturer", "manufacturer.uid");
                    break;
                case SyncOpType.UpsertFood:
                    RequireId(errors, op.Food, op.Food?.Uid, "food", "food.uid");
                    break;
                case SyncOpType.UpsertEntry:
                    RequireId(errors, op.Entry, op.Entry?.Id, "entry", "entry.id");
                    break;
                case SyncOpType.SetFavorite:
                    RequireId(errors, op.Favorite, op.Favorite?.FoodUid, "favorite", "favorite.foodUid");
                    if (op.Favorite is not null && op.Favorite.IsFavorite is null)
                    {
                        errors.Add("favorite.isFavorite", "Required.");
                    }

                    break;
                case SyncOpType.DeleteEntry:
                    if (op.EntryId is null || op.EntryId == Guid.Empty)
                    {
                        errors.Add("entryId", "Required.");
                    }

                    break;
                default:
                    errors.Add("type", op.Type is null ? "Required." : "The value is not valid.");
                    break;
            }
        }

        private static void RequireId(ValidationErrors errors, object? payload, Guid? id, string payloadKey, string idKey)
        {
            if (payload is null)
            {
                errors.Add(payloadKey, "Required.");
            }
            else if (id is null || id == Guid.Empty)
            {
                errors.Add(idKey, "Required.");
            }
        }

        // ---- manufacturers ----------------------------------------------------------------

        private async Task<PushResult> UpsertManufacturerAsync(
            Guid opId, ManufacturerState state, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            // A device uid merged earlier in this batch addresses the manufacturer it was merged into.
            var sentUid = state.Uid!.Value;
            Guid? mergedInto = _merged.TryGetValue(sentUid, out var target) ? target : null;
            var uid = mergedInto ?? sentUid;
            var existing = await db.Manufacturers.SingleOrDefaultAsync(m => m.Uid == uid, cancellationToken);
            if (existing is not null && StoredWins(existing.EditedAt, existing.ArrivedAt, editedAt, arrivedAt))
            {
                return new PushResult(opId, SyncOpStatus.Superseded, null, mergedInto);
            }

            var errors = new ValidationErrors();
            if (!InputRules.Name(errors, "manufacturer.name", state.Name, InputRules.MaxFoodNameLength))
            {
                return Rejected(opId, errors);
            }

            var searchName = SearchText.Normalize(state.Name!);
            var sameName = await db.Manufacturers.SingleOrDefaultAsync(m => m.SearchName == searchName && m.Uid != uid, cancellationToken);

            if (existing is null && sameName is not null)
            {
                // The same producer was created on another device: use that one, like the create endpoint does.
                _merged[uid] = sameName.Uid;
                if (sameName.IsArchived && !state.IsArchived)
                {
                    // Never older than the archive it undoes, so a repeated push of that archive loses.
                    sameName.IsArchived = false;
                    sameName.EditedAt = new DateTime(Kernel.UnarchiveEditTime(editedAt.Ticks, sameName.EditedAt.Ticks), DateTimeKind.Utc);
                    sameName.ArrivedAt = arrivedAt;
                }

                return new PushResult(opId, SyncOpStatus.Merged, null, sameName.Uid);
            }

            if (sameName is not null)
            {
                errors.Add("manufacturer.name", "A manufacturer with this name already exists.");
                return Rejected(opId, errors);
            }

            var manufacturer = existing ?? db.Manufacturers.Add(new Manufacturer { Uid = uid }).Entity;
            manufacturer.Name = state.Name!.Trim();
            manufacturer.IsArchived = state.IsArchived;
            manufacturer.EditedAt = editedAt;
            manufacturer.ArrivedAt = arrivedAt;
            return new PushResult(opId, SyncOpStatus.Applied, null, mergedInto);
        }

        // ---- foods ------------------------------------------------------------------------

        private async Task<PushResult> UpsertFoodAsync(
            Guid opId, FoodState state, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            var uid = state.Uid!.Value;
            var existing = await db.Foods.Include(f => f.Portions).SingleOrDefaultAsync(f => f.Uid == uid, cancellationToken);
            if (existing is not null && StoredWins(existing.EditedAt, existing.ArrivedAt, editedAt, arrivedAt))
            {
                return new PushResult(opId, SyncOpStatus.Superseded, null, null);
            }

            var errors = new ValidationErrors();
            state.ToFoodInput().Validate(errors, "food.");

            Manufacturer? manufacturer = null;
            if (state.ManufacturerUid is { } sentUid)
            {
                var manufacturerUid = _merged.GetValueOrDefault(sentUid, sentUid);
                manufacturer = await db.Manufacturers.AsNoTracking().SingleOrDefaultAsync(m => m.Uid == manufacturerUid, cancellationToken);
                if (manufacturer is null)
                {
                    errors.Add("food.manufacturerUid", "The manufacturer does not exist.");
                }
                else if (manufacturer.IsArchived && manufacturer.Id != existing?.ManufacturerId)
                {
                    errors.Add("food.manufacturerUid", "The manufacturer is archived.");
                }
            }

            var portions = state.Portions ?? [];
            var seen = new HashSet<Guid>();
            for (var i = 0; i < portions.Count; i++)
            {
                if (portions[i] is { } portion && (portion.Uid is not { } portionUid || portionUid == Guid.Empty || !seen.Add(portionUid)))
                {
                    errors.Add($"food.portions[{i}].uid", "Each portion needs its own uid.");
                }
            }

            var foreign = await db.Portions.AsNoTracking()
                .Where(p => seen.Contains(p.Uid) && p.Food!.Uid != uid)
                .Select(p => p.Uid)
                .ToListAsync(cancellationToken);
            for (var i = 0; i < portions.Count; i++)
            {
                if (portions[i]?.Uid is { } portionUid && foreign.Contains(portionUid))
                {
                    errors.Add($"food.portions[{i}].uid", "The portion belongs to another food.");
                }
            }

            // Checked against the database as it is now, after this batch's earlier operations.
            await FoodEndpoints.CheckBarcodeAsync(
                db, state.ToFoodInput().NormalizedBarcode, existing?.Id, state.IsArchived, errors, "food.barcode", cancellationToken);

            if (errors.HasErrors)
            {
                return Rejected(opId, errors);
            }

            var food = existing ?? db.Foods.Add(new Food { Uid = uid }).Entity;
            food.Name = state.Name!.Trim();
            food.ManufacturerId = manufacturer?.Id;
            food.Basis = state.Basis!.Value;
            food.Kcal = state.Kcal!.Value;
            food.Protein = state.Protein!.Value;
            food.Fat = state.Fat!.Value;
            food.Carbs = state.Carbs!.Value;
            food.StandardPortionGrams = state.StandardPortionGrams;
            food.IsArchived = state.IsArchived;
            food.Source = state.Source!.Value;
            food.Barcode = state.ToFoodInput().NormalizedBarcode;
            food.EditedAt = editedAt;
            food.ArrivedAt = arrivedAt;

            // Portions are matched by uid: kept ones are updated, new ones added, missing ones removed.
            food.Portions.RemoveAll(p => !seen.Contains(p.Uid));
            foreach (var portionState in portions)
            {
                var portion = food.Portions.SingleOrDefault(p => p.Uid == portionState!.Uid);
                if (portion is null)
                {
                    portion = new Portion { Uid = portionState!.Uid!.Value };
                    food.Portions.Add(portion);
                }

                portion.Name = portionState!.Name!.Trim();
                portion.Grams = portionState.Grams!.Value;
            }

            return new PushResult(opId, SyncOpStatus.Applied, null, null);
        }

        // ---- entries ----------------------------------------------------------------------

        private async Task<PushResult> UpsertEntryAsync(
            Guid opId, EntryState state, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            var id = state.Id!.Value;
            if (await db.IsForeignEntryAsync(id, cancellationToken)) return Rejected(opId, "entryId", "Entry id is unavailable.");
            var existing = await db.Entries.IgnoreQueryFilters(["Deleted"]).SingleOrDefaultAsync(e => e.Id == id, cancellationToken);
            var decision = Kernel.ResolveEntrySync(existing is not null, existing?.DeletedAt is not null,
                existing?.EditedAt.Ticks ?? 0L, existing?.ArrivedAt.Ticks ?? 0L, editedAt.Ticks, arrivedAt.Ticks);
            if (decision == 1)
            {
                return new PushResult(opId, SyncOpStatus.Deleted, null, null);
            }

            if (decision == 2)
            {
                return new PushResult(opId, SyncOpStatus.Superseded, null, null);
            }

            var errors = new ValidationErrors();
            if (state.Date is null)
            {
                errors.Add("entry.date", "Required.");
            }

            if (state.Kind is not { } kind || !Enum.IsDefined(kind))
            {
                errors.Add("entry.kind", "Required.");
                return Rejected(opId, errors);
            }

            if (existing is not null && existing.Kind != kind)
            {
                errors.Add("entry.kind", "The kind of an entry can't change.");
            }

            Food? food = null;
            NutritionValues? totals = null;
            if (kind == EntryKind.Quick)
            {
                CheckQuick(state, errors);
            }
            else
            {
                totals = CheckFoodEntry(state, errors);
                if (state.FoodUid is { } foodUid)
                {
                    food = await db.Foods.AsNoTracking().SingleOrDefaultAsync(f => f.Uid == foodUid, cancellationToken);
                    if (food is null)
                    {
                        errors.Add("entry.foodUid", "The food does not exist.");
                    }
                    else if (food.IsArchived && food.Id != existing?.FoodId)
                    {
                        errors.Add("entry.foodUid", "The food is archived.");
                    }
                }
            }

            if (errors.HasErrors)
            {
                return Rejected(opId, errors);
            }

            var entry = existing ?? db.Entries.Add(new Entry { Id = id, LoggedAt = editedAt }).Entity;
            entry.Date = state.Date!.Value;
            entry.Kind = kind;
            entry.EditedAt = editedAt;
            entry.ArrivedAt = arrivedAt;
            if (kind == EntryKind.Quick)
            {
                ApplyQuick(entry, state.Quick!);
            }
            else
            {
                ApplyFood(entry, state, food!, totals!);
            }

            if (existing is null && food is not null)
            {
                // Counted for the pushing user only, in SQL like the create endpoint, so parallel entries for the same food each count.
                await FoodStates.RecordUseAsync(db, food.Id, editedAt, cancellationToken);
            }

            return new PushResult(opId, SyncOpStatus.Applied, null, null);
        }

        // ---- favourites -------------------------------------------------------------------

        /// <summary>
        /// The calling user's own favourite flag of a shared food. Last change wins per user and
        /// food by device edit time (arrival breaks a tie); other users' flags and the food row
        /// are not touched.
        /// </summary>
        private async Task<PushResult> SetFavoriteAsync(
            Guid opId, FavoriteState state, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            var uid = state.FoodUid!.Value;
            var foodId = await db.Foods.AsNoTracking().Where(f => f.Uid == uid).Select(f => (int?)f.Id).SingleOrDefaultAsync(cancellationToken);
            if (foodId is null)
            {
                var errors = new ValidationErrors();
                errors.Add("favorite.foodUid", "The food does not exist.");
                return Rejected(opId, errors);
            }

            var stored = await FoodStates.SetFavoriteAsync(db, foodId.Value, state.IsFavorite!.Value, editedAt, arrivedAt, cancellationToken);
            return new PushResult(opId, stored ? SyncOpStatus.Applied : SyncOpStatus.Superseded, null, null);
        }

        private static void CheckQuick(EntryState state, ValidationErrors errors)
        {
            if (state.Quick is not { } quick)
            {
                errors.Add("entry.quick", "Required.");
            }
            else
            {
                quick.Validate(errors, "entry.quick.");
            }

            if (state.FoodUid is not null)
            {
                errors.Add("entry.foodUid", "A quick entry has no food.");
            }

            if (state.Grams is not null || state.PortionFraction is not null)
            {
                errors.Add("entry.grams", "A quick entry has no grams or portion fraction.");
            }

            if (Per100g(state).Any(v => v is not null) || PerPortion(state).Any(v => v is not null))
            {
                errors.Add("entry.kcalPer100g", "A quick entry has no food values.");
            }
        }

        /// <summary>
        /// A food entry: a food, a name, and either grams with the per-100 g snapshot or (portion-only)
        /// a fraction with the one-portion snapshot. Ranges as in item 16a. Returns the totals when the
        /// amount and snapshot are valid; values too large to compute with are an error, not a failure
        /// of the whole push.
        /// </summary>
        private static NutritionValues? CheckFoodEntry(EntryState state, ValidationErrors errors)
        {
            if (state.FoodUid is null || state.FoodUid == Guid.Empty)
            {
                errors.Add("entry.foodUid", "Required.");
            }

            InputRules.Name(errors, "entry.foodName", state.FoodName, InputRules.MaxFoodNameLength);

            if (state.Quick is not null)
            {
                errors.Add("entry.quick", "Only a quick entry has quick values.");
            }

            var amountErrors = new ValidationErrors();
            if (state.PortionFraction is { } fraction)
            {
                InputRules.PortionFraction(amountErrors, "entry.portionFraction", fraction);
            }

            if (state.Grams is { } grams)
            {
                InputRules.Grams(amountErrors, "entry.grams", grams);
                CheckSnapshot(amountErrors, "Per100g", Per100g(state), per100g: true);
                if (PerPortion(state).Any(v => v is not null))
                {
                    amountErrors.Add("entry.kcalPerPortion", "An entry with grams has no one-portion values.");
                }
            }
            else if (state.PortionFraction is null)
            {
                amountErrors.Add("entry.grams", "Send grams or a portion fraction.");
            }
            else
            {
                CheckSnapshot(amountErrors, "PerPortion", PerPortion(state), per100g: false);
                if (Per100g(state).Any(v => v is not null))
                {
                    amountErrors.Add("entry.kcalPer100g", "An entry without grams has no per-100 g values.");
                }
            }

            if (amountErrors.HasErrors)
            {
                foreach (var (key, messages) in amountErrors.ToDictionary())
                {
                    foreach (var message in messages)
                    {
                        errors.Add(key, message);
                    }
                }

                return null;
            }

            CoreValues result = default;
            var status = state.Grams is { } g
                ? Kernel.TryForEntry(Nutrition.ToCore(ToValues(Per100g(state))), g, ref result)
                : Kernel.TryForPortionFraction(Nutrition.ToCore(ToValues(PerPortion(state))), state.PortionFraction!.Value, ref result);
            if (status == Status.DecimalOverflow)
            {
                errors.Add(state.Grams is null ? "entry.kcalPerPortion" : "entry.kcalPer100g", "The values are too large.");
                return null;
            }
            if (status != Status.Ok) throw new InvalidOperationException($"Native AK0 kernel failed: {status}.");
            return Nutrition.FromCore(result);
        }

        private static readonly string[] SnapshotNames = ["kcal", "protein", "fat", "carbs"];

        private static void CheckSnapshot(ValidationErrors errors, string suffix, decimal?[] values, bool per100g)
        {
            var valid = true;
            for (var i = 0; i < values.Length; i++)
            {
                valid &= InputRules.NutritionValue(errors, $"entry.{SnapshotNames[i]}{suffix}", values[i]);
            }

            if (!valid || !per100g)
            {
                return;
            }

            var limits = Kernel.CheckPer100gLimits(Nutrition.ToCore(ToValues(values)), false, 0m);
            if (limits.KcalOver)
            {
                errors.Add("entry.kcalPer100g", $"At most {InputRules.MaxKcalPer100g} kcal per 100 g.");
            }

            if (limits.MacrosOver)
            {
                const string message = "Protein, fat and carbs together are at most 100 g per 100 g.";
                errors.Add("entry.proteinPer100g", message);
                errors.Add("entry.fatPer100g", message);
                errors.Add("entry.carbsPer100g", message);
            }
        }

        private static decimal?[] Per100g(EntryState s) => [s.KcalPer100g, s.ProteinPer100g, s.FatPer100g, s.CarbsPer100g];

        private static decimal?[] PerPortion(EntryState s) => [s.KcalPerPortion, s.ProteinPerPortion, s.FatPerPortion, s.CarbsPerPortion];

        private static NutritionValues ToValues(decimal?[] v) => new(v[0]!.Value, v[1]!.Value, v[2]!.Value, v[3]!.Value);

        private static void ApplyQuick(Entry entry, QuickInput quick)
        {
            entry.FoodId = null;
            entry.FoodName = "";
            entry.Note = quick.CleanNote();
            entry.Grams = null;
            entry.PortionFraction = null;
            SetSnapshots(entry, null, null);
            entry.Kcal = quick.Kcal!.Value;
            entry.Protein = quick.Protein ?? 0m;
            entry.Fat = quick.Fat ?? 0m;
            entry.Carbs = quick.Carbs ?? 0m;
        }

        /// <summary>
        /// Stores the sent snapshot and the totals computed from it with the item 14 rounding
        /// (grams × per-100 g, or one portion × fraction; see <see cref="CheckFoodEntry"/>).
        /// </summary>
        private static void ApplyFood(Entry entry, EntryState state, Food food, NutritionValues totals)
        {
            entry.FoodId = food.Id;
            entry.FoodName = state.FoodName!.Trim();
            entry.Note = null;
            entry.PortionFraction = state.PortionFraction;
            entry.Grams = state.Grams;
            if (state.Grams is not null)
            {
                SetSnapshots(entry, ToValues(Per100g(state)), null);
            }
            else
            {
                SetSnapshots(entry, null, ToValues(PerPortion(state)));
            }

            entry.Kcal = totals.Kcal;
            entry.Protein = totals.Protein;
            entry.Fat = totals.Fat;
            entry.Carbs = totals.Carbs;
        }

        private static void SetSnapshots(Entry entry, NutritionValues? per100g, NutritionValues? onePortion)
        {
            entry.KcalPer100g = per100g?.Kcal;
            entry.ProteinPer100g = per100g?.Protein;
            entry.FatPer100g = per100g?.Fat;
            entry.CarbsPer100g = per100g?.Carbs;
            entry.KcalPerPortion = onePortion?.Kcal;
            entry.ProteinPerPortion = onePortion?.Protein;
            entry.FatPerPortion = onePortion?.Fat;
            entry.CarbsPerPortion = onePortion?.Carbs;
        }

        /// <summary>
        /// Deletes an entry (a tombstone). Any time wins: a delete wins over edits. An unknown id still
        /// gets a tombstone, so a create that arrives later stays deleted.
        /// </summary>
        private async Task<PushResult> DeleteEntryAsync(
            Guid opId, Guid id, DateTime editedAt, DateTime arrivedAt, CancellationToken cancellationToken)
        {
            if (await db.IsForeignEntryAsync(id, cancellationToken)) return Rejected(opId, "entryId", "Entry id is unavailable.");
            var existing = await db.Entries.IgnoreQueryFilters(["Deleted"]).SingleOrDefaultAsync(e => e.Id == id, cancellationToken);
            if (existing is null)
            {
                db.Entries.Add(new Entry
                {
                    Id = id,
                    Date = DateOnly.MinValue,
                    Kind = EntryKind.Quick,
                    FoodName = "",
                    LoggedAt = editedAt,
                    EditedAt = editedAt,
                    ArrivedAt = arrivedAt,
                    DeletedAt = arrivedAt,
                });
            }
            else if (existing.DeletedAt is null)
            {
                existing.DeletedAt = arrivedAt;
                existing.EditedAt = editedAt;
                existing.ArrivedAt = arrivedAt;
            }

            return new PushResult(opId, SyncOpStatus.Applied, null, null);
        }
    }
}
