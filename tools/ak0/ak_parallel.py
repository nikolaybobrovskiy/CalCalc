"""Static eligibility for ordered parallel reductions. Independent of the native scheduler."""

from ak_syntax import Diagnostic, record_slice

MAX_WORKERS = 8
ROWS_PER_WORKER = 262144
HEAP_SITE = "parallel reduce"


def register(program, fn, expr):
    """Record both real call edges, even when execution may take the small-input path."""
    merge_token, site = expr.names
    source = expr.args[0].token
    name = fn.name.text
    batch = program.functions.get(expr.token.text)
    merge = program.functions.get(merge_token.text)

    def reject(code, message, token=site):
        raise Diagnostic(
            code,
            message,
            token,
            function=name,
            input=source.text,
            batch=expr.token.text,
            combine=merge_token.text,
        )

    if expr is not fn.body or fn.generics or len(fn.params) != 1:
        reject("PARALLEL_SHAPE", "Use parallel reduce as the complete body of a one-slice function")
    ty = fn.buffers.get(source.text)
    if not record_slice(ty):
        reject("PARALLEL_INPUT", "Pass the original read-only record slice parameter", source)
    if (
        not batch
        or batch.generics
        or len(batch.params) != 1
        or batch.params[0][1] != ty
        or batch.result != fn.result
    ):
        reject(
            "PARALLEL_BATCH", "Expected a matching named batch over this record slice", expr.token
        )
    if not merge or not merge.composes or merge.composes.text != batch.name.text:
        reject(
            "PARALLEL_COMBINE",
            "The combine function must declare composes for this exact batch",
            merge_token,
        )
    # The update and composition passes validate the merge signature and law.
    # Never infer purity or arithmetic safety from mere absence of a local diagnostic.
    for kernel in (batch, merge):
        if not kernel.no_heap or not kernel.no_overflow:
            reject(
                "PARALLEL_EFFECT",
                "Both reduction kernels must declare no_heap and no_overflow",
                kernel.name,
            )
    program.parallel_sites[name] = expr
    program.calls[name][batch.name.text] = expr.token
    program.calls[name][merge.name.text] = merge_token
    return batch.result


def bonuses(remainder):
    return tuple(int(i < remainder) for i in range(MAX_WORKERS))


def validate_partition(count, remainder, offsets):
    # Symbolic length n = count*q + remainder, q >= 1. Each chunk has
    # length q + offsets[i]. The last chunk consumes the remaining suffix.
    if (
        not 1 <= count <= MAX_WORKERS
        or not 0 <= remainder < count
        or len(offsets) < count
        or any(x not in (0, 1) for x in offsets[:count])
        or sum(offsets[:count]) != remainder
    ):
        raise Diagnostic(
            "PARALLEL_SCHEDULE",
            "Partition does not exhaust the source in nonempty chunks",
            workers=count,
            remainder=remainder,
        )


def checked_partitions():
    rows = tuple(bonuses(r) for r in range(MAX_WORKERS))
    for count in range(1, MAX_WORKERS + 1):
        for remainder in range(count):
            validate_partition(count, remainder, rows[remainder])
    return rows


def merge_tree(count):
    """Postorder program: combine adjacent slots and keep each result in the left slot."""
    operations = []

    def split(lo, hi):
        if hi - lo > 1:
            mid = lo + (hi - lo) // 2
            split(lo, mid)
            split(mid, hi)
            operations.append((lo, mid))

    split(0, count)
    return tuple(operations)


def validate_tree(count, operations):
    """Replay with interval ownership, independently of the tree builder."""

    def fail():
        raise Diagnostic(
            "PARALLEL_SCHEDULE", "Need one balanced ordered cover of the input", workers=count
        )

    if not 1 <= count <= MAX_WORKERS or len(operations) != count - 1:
        fail()
    live = {index: index + 1 for index in range(count)}
    for left, right in operations:
        if left not in live or right not in live or live[left] != right:
            fail()
        stop = live.pop(right)
        if abs((right - left) - (stop - right)) > 1:
            fail()
        live[left] = stop
    if live != {0: count}:
        fail()


def checked_trees():
    programs = []
    for count in range(1, MAX_WORKERS + 1):
        tree = merge_tree(count)
        validate_tree(count, tree)
        programs.append(tree)
    return tuple(programs)


def certified_plans(program, certificates):
    """Called only after all ordinary obligations and linked laws have succeeded."""
    plans = {}
    if program.parallel_sites:
        checked_trees()
        checked_partitions()
    for name, expr in program.parallel_sites.items():
        merge, site = expr.names
        law = certificates.get(merge.text)
        if (
            not law
            or law["batch"] != expr.token.text
            or law["domain"] != "ordered_nonempty_chunks"
            or not all(law[k] for k in ("admission", "closure", "associative"))
        ):
            raise Diagnostic(
                "PARALLEL_UNPROVEN",
                "Missing ordered composition certificate",
                site,
                function=name,
                batch=expr.token.text,
                combine=merge.text,
            )
        # The checked batch domain is hereditary on nonempty contiguous subsets:
        # every summed component is nonnegative, bounded by the validated total.
        plans[name] = {
            "input": expr.args[0].token.text,
            "batch": expr.token.text,
            "combine": merge.text,
            "strategy": "balanced_ordered",
            "contiguous": True,
            "nonempty": True,
            "partition_classes": sum(range(1, MAX_WORKERS + 1)),
            "workers": "auto",
            "max_workers": MAX_WORKERS,
            "rows_per_worker": ROWS_PER_WORKER,
            "bounded_totals": law["bounded_totals"],
        }
    return plans
