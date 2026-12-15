"""AK0 command line."""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from ak_abi import describe, manifest_v2, module_name
from ak_boundary import test_ranges
from ak_check import LANGUAGE, Program
from ak_export import export_library, generate_v2
from ak_native import build_program
from ak_syntax import Diagnostic, Parser
from ak03.ast import LANGUAGE_V3
from ak03.checker import check_source as check_source_v3
from ak03.inspect_propose import inspect_v3, manifest_v3, propose_body_v3, propose_decls_v3
from ak03.parser import is_v3_source

# Signature strings already include the declared contracts. Keep the same
# representation as full inspection without pulling in proof and build plans.
EDIT_FIELDS = (
    "ok",
    "language",
    "revision",
    "symbol",
    "signature",
    "doc",
    "body",
    "types",
    "callers",
    "dependencies",
    "dependency_docs",
    "dependency_effects",
    "effects",
    "no_heap_from",
    "no_overflow_from",
    "batch_contract",
)


EDIT_FIELDS_V2 = (
    "ok",
    "language",
    "revision",
    "symbol",
    "signature",
    "body",
    "exported",
    "interfaces",
    "records",
)


def declaration_spans(source):
    """Parse declarations independently of their referenced types, retaining exact ranges."""
    parser = Parser(source)
    parser.module_v2()
    return {name: (a, b, source[a:b]) for name, (a, b) in parser.declaration_ranges.items()}


def checked_manifest(program, stem):
    from ak_csharp_v2 import bindings

    abi = manifest_v2(program, module_name(None, stem))
    # Naming validation does not depend on the library bytes.
    generate_v2(bindings, {**abi, "library_sha256": "0" * 64})
    return abi


def interface_diff(before, after):
    diff = {}
    for kind in ("records", "exports"):

        def semantic(item):
            return {k: v for k, v in item.items() if k not in ("symbol", "rust_name")}

        old = {item["name"]: semantic(item) for item in before[kind]}
        new = {item["name"]: semantic(item) for item in after[kind]}
        diff[kind + "_added"] = [name for name in new if name not in old]
        diff[kind + "_removed"] = [name for name in old if name not in new]
        diff[kind + "_changed"] = [name for name in old if name in new and old[name] != new[name]]
    return diff


def propose_declarations(program, args):
    if not program.is_v2:
        raise Diagnostic("UNSUPPORTED_V2", "Declaration proposals require AK0/0.21")
    if args.revision != program.revision:
        raise Diagnostic(
            "STALE_REVISION",
            "Inspect the current source before editing",
            revision=program.revision,
            language="AK0/0.21",
        )
    old = declaration_spans(program.source)
    if args.from_file is not None:
        args.decls = read_body(args.from_file)
    replacements = declaration_spans(args.decls or "")
    removed = set(args.remove)
    if len(removed) != len(args.remove) or removed & replacements.keys():
        raise Diagnostic("DUPLICATE", "Each declaration may be edited only once")
    missing = removed - old.keys()
    if missing:
        raise Diagnostic(
            "UNKNOWN_DECLARATION", "Cannot remove an unknown declaration", symbols=sorted(missing)
        )
    edits = []
    for name, (start, end, _) in old.items():
        if name in removed or name in replacements:
            edits.append((start, end, replacements[name][2] if name in replacements else ""))
    source = program.source
    for start, end, text in reversed(edits):
        source = source[:start] + text + source[end:]
    additions = [value[2] for name, value in replacements.items() if name not in old]
    if additions:
        newline = "\r\n" if "\r\n" in source else "\n"
        source += "" if not source or source.endswith("\n") else newline
        source += newline.join(additions) + newline
    if not Parser(source).selects_v2():
        raise Diagnostic(
            "EXPORT_UNSUPPORTED" if args.allow_abi_change else "ABI_CHANGE",
            "ABI v2 requires at least one export",
        )
    candidate = Program(source)
    before = manifest_v2(program, module_name(None, args.source.stem))
    after = checked_manifest(candidate, args.source.stem)
    diff = interface_diff(before, after)
    if not args.allow_abi_change and any(
        diff[kind + suffix]
        for kind in ("records", "exports")
        for suffix in ("_removed", "_changed")
    ):
        raise Diagnostic(
            "ABI_CHANGE",
            "Existing public interfaces require --allow-abi-change",
            abi_diff=diff,
            language="AK0/0.21",
        )
    fd, stage = tempfile.mkstemp(prefix=".ak0-", dir=args.output.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(candidate.source.encode("utf-8"))
        if args.source.read_bytes() != program.source.encode("utf-8"):
            raise Diagnostic(
                "STALE_REVISION", "Source changed during proposal", language="AK0/0.21"
            )
        os.link(stage, args.output)
    finally:
        os.unlink(stage)
    return {
        "ok": True,
        "language": "AK0/0.21",
        "revision": candidate.revision,
        "based_on": program.revision,
        "output": str(args.output),
        "abi_diff": diff,
    }


def read_body(path):
    if path == "-":
        if sys.stdin is None:
            raise Diagnostic("IO", "Standard input is unavailable")
        data = sys.stdin.buffer.read()
    else:
        data = Path(path).read_bytes()
    return data.decode("utf-8-sig")


def main():
    parser = argparse.ArgumentParser(description="AK0 native kernel compiler")
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("check", "inspect", "propose", "propose-decls", "build", "test", "export"):
        command = sub.add_parser(action, allow_abbrev=action != "propose-decls")
        command.add_argument("source", type=Path)
        if action == "test":
            command.add_argument("symbol", nargs="?", help="Optional boundary-test entry point")
            command.add_argument("--show-cases", action="store_true", help="List generated inputs")
        if action in ("inspect", "propose"):
            command.add_argument("symbol")
        if action == "inspect":
            command.add_argument(
                "--edit", action="store_true", help="Only the body, interfaces and edit constraints"
            )
        if action in ("check", "inspect", "propose", "propose-decls", "build"):
            command.add_argument(
                "--import-dir",
                action="append",
                type=Path,
                default=[],
                help="Additional directory to search for imported AK0 modules",
            )
            command.add_argument(
                "--schema-ddl",
                type=Path,
                help="Trusted SQLite DDL .sql file for mandatory build/optional check verification",
            )
            command.add_argument(
                "--verify-db",
                type=Path,
                help="Read-only reference SQLite .db file for schema and trigger verification",
            )
        if action == "propose":
            command.add_argument("--revision", required=True)
            command.add_argument("--dependency-fingerprint")
            command.add_argument("--allow-cap-change", action="store_true")
            body = command.add_mutually_exclusive_group(required=True)
            body.add_argument("--body", help="New body without outer braces")
            body.add_argument(
                "--from-file", metavar="PATH", help="UTF-8 body without outer braces; - reads stdin"
            )
        if action == "propose-decls":
            command.add_argument("--revision")
            command.add_argument("--dependency-fingerprint")
            decls = command.add_mutually_exclusive_group()
            decls.add_argument("--decls", help="Top-level declarations to insert or replace")
            decls.add_argument(
                "--from-file", metavar="PATH", help="UTF-8 declarations; - reads stdin"
            )
            command.add_argument("--remove", action="append", default=[])
            command.add_argument("--allow-abi-change", action="store_true")
            command.add_argument("--allow-cap-change", action="store_true")
            command.add_argument("--allow-schema-change", action="store_true")
        if action == "build":
            command.add_argument(
                "--target",
                choices=("native", "rust-service"),
                default="native",
                help="Build target: native binary (AK0/0.20) or standalone Rust service crate (AK0/0.3)",
            )
            command.add_argument(
                "--stream",
                choices=("auto", "off", "require", "batch"),
                default="auto",
                help="Choose automatically, buffer fully, require row streaming or require bounded batches",
            )
            command.add_argument(
                "--batch-size",
                metavar="ROWS",
                help="Bounded batch capacity in rows; implies --stream batch",
            )
            command.add_argument(
                "--layout",
                choices=("auto", "aos", "soa"),
                default="auto",
                help="Choose storage automatically, preserve rows, or require verified columns",
            )
        if action == "export":
            command.add_argument(
                "--name", help="PascalCase module name; defaults to the source file stem"
            )
            command.add_argument(
                "--target",
                choices=("native", "wasm", "both"),
                default="native",
                help="Export target: native shared library, wasm32 module + TypeScript, or both",
            )
            command.add_argument(
                "--admission",
                choices=("auto", "separate", "require"),
                default="auto",
                help="Combine validation with an eligible fold, keep separate checks, or require one pass",
            )
        if action in ("build", "export"):
            command.add_argument(
                "--fusion",
                choices=("auto", "off", "require"),
                default="auto",
                help="Fuse verified sibling folds, retain source loops or require fusion",
            )
            command.add_argument(
                "--simd",
                choices=("auto", "off", "llvm", "require"),
                default="auto",
                help="Auto-plan, disable vector passes, leave source to LLVM, or require packed loop evidence",
            )
            command.add_argument(
                "--cpu",
                choices=("portable", "native"),
                default="portable",
                help="Use the portable baseline or opt into this host CPU's features",
            )
        if action in ("build", "propose", "propose-decls", "export"):
            command.add_argument("-o", "--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.action == "propose" and args.from_file is not None:
            # Finish reading a potentially slow pipe before taking the source snapshot.
            args.body = read_body(args.from_file)

        answer = compile_request(args)
    except Diagnostic as exc:
        answer = exc.data
    except FileExistsError:
        answer = {"ok": False, "code": "OUTPUT_EXISTS", "message": "Choose a new output path"}
    except (OSError, UnicodeError, subprocess.TimeoutExpired) as exc:
        answer = {"ok": False, "code": "IO", "message": str(exc)}
    except RecursionError:
        answer = {"ok": False, "code": "TOO_DEEP", "message": "Program nesting limit exceeded"}
    answer.setdefault("language", "AK0/0.21" if args.action == "propose-decls" else LANGUAGE)
    print(json.dumps(answer))
    return 0 if answer["ok"] else 1


def _default_v3_verifier_bin():
    root = Path(__file__).resolve().parent
    exe = "ak0_sql_verify.exe" if os.name == "nt" else "ak0_sql_verify"
    for profile in ("release", "debug"):
        cand = root / "runtime_v3" / "target" / profile / exe
        if cand.exists():
            return cand
    return None


def compile_v3_request(args, source):
    if args.action == "export":
        raise Diagnostic("UNSUPPORTED_V3", "Use 'build --target rust-service' for AK0/0.3 service modules", language=LANGUAGE_V3)
    if args.action == "test":
        raise Diagnostic("UNSUPPORTED_V3", "Action 'test' is not supported for AK0/0.3 (use 'check' or 'build --target rust-service')", language=LANGUAGE_V3)

    search_paths = [args.source.resolve().parent, *getattr(args, "import_dir", [])]
    ddl_path = getattr(args, "schema_ddl", None)
    ddl_sql = ddl_path.read_bytes().decode("utf-8-sig") if ddl_path else None
    db_path = getattr(args, "verify_db", None)
    verifier_bin = _default_v3_verifier_bin()

    require_dqs_zero = False
    if args.action == "build":
        if args.target != "rust-service":
            raise Diagnostic(
                "UNSUPPORTED_V3",
                "AK0/0.3 build requires --target rust-service",
                language=LANGUAGE_V3,
            )
        require_dqs_zero = True

    prog = check_source_v3(
        source,
        search_paths=search_paths,
        ddl_sql=ddl_sql,
        db_path=db_path,
        verifier_bin=verifier_bin,
        require_dqs_zero=require_dqs_zero,
    )
    if args.action == "build" and args.target == "rust-service" and prog.schemas and ddl_sql is None and db_path is None:
        raise Diagnostic(
            "SCHEMA_VERIFICATION_REQUIRED",
            "build --target rust-service with a schema requires --schema-ddl or --verify-db for mandatory SQLite verification",
            language=LANGUAGE_V3,
        )
    if args.action == "check":
        return {"ok": True, **manifest_v3(prog)}
    if args.action == "inspect":
        return inspect_v3(prog, args.symbol, edit=args.edit)
    if args.action == "propose":
        return propose_body_v3(
            args.source,
            prog,
            args.symbol,
            args.revision,
            args.body,
            args.output,
            dependency_fingerprint=args.dependency_fingerprint,
            allow_cap_change=args.allow_cap_change,
            search_paths=search_paths,
            ddl_sql=ddl_sql,
            ddl_path=ddl_path,
            db_path=db_path,
            verifier_bin=verifier_bin,
        )
    if args.action == "propose-decls":
        decls_text = read_body(args.from_file) if args.from_file is not None else args.decls
        return propose_decls_v3(
            args.source,
            prog,
            revision=args.revision,
            dependency_fingerprint=args.dependency_fingerprint,
            decls_text=decls_text,
            remove_names=args.remove,
            allow_abi_change=args.allow_abi_change,
            allow_cap_change=args.allow_cap_change,
            allow_schema_change=args.allow_schema_change,
            output_path=args.output,
            search_paths=search_paths,
            ddl_sql=ddl_sql,
            ddl_path=ddl_path,
            db_path=db_path,
            verifier_bin=verifier_bin,
        )
    if args.action == "build":
        from ak03.emit_rust import emit_rust_service

        return emit_rust_service(prog, args.output, name=args.source.stem)
    raise Diagnostic("UNSUPPORTED_V3", f"Action '{args.action}' is not supported for AK0/0.3", language=LANGUAGE_V3)


def compile_request(args):
    source = args.source.read_bytes().decode("utf-8-sig")
    if is_v3_source(source):
        return compile_v3_request(args, source)
    if args.action == "export":
        return export_library(
            source,
            args.output,
            name=args.name,
            stem=args.source.stem,
            mode=args.simd,
            cpu=args.cpu,
            fusion=args.fusion,
            admission=args.admission,
            target=args.target,
        )
    program = Program(
        source,
        allow_unproven=args.action in ("test", "inspect", "propose"),
    )
    if args.action == "propose-decls":
        return propose_declarations(program, args)
    if program.is_v2 and args.action not in ("inspect", "propose"):
        if args.action != "check":
            raise Diagnostic("UNSUPPORTED_V2", "This command is not yet supported for AK0/0.21")
        abi = manifest_v2(program, module_name(None, args.source.stem))
        return {
            "ok": True,
            "language": "AK0/0.21",
            "revision": program.revision,
            "functions": list(program.functions),
            "types": list(program.types),
            "export_abi": abi,
        }
    if args.action == "test":
        return test_ranges(program, args.symbol, args.show_cases)
    if args.action == "check":
        return {
            "ok": True,
            "functions": list(program.functions),
            "entry": program.entry.name.text,
            "export_abi": describe(program),
            "access_checks": sum(map(len, program.accesses.values())),
            "range_checks": program.range_count,
            "update_checks": program.update_count,
            "append_laws": program.append_laws,
            "composition_laws": program.composition_laws,
            "parallel_plans": program.parallel_plans,
            "simd_plans": program.simd_plans,
            "layout_plan": program.layout_plan,
            "fusion_plan": program.fusion_plan,
            "stream_plan": program.stream_plan,
            "batch_plan": program.batch_plan,
            "collection_checks": program.collection_count,
            "aggregate_checks": program.aggregate_count,
            "field_checks": sum(len(fn.field_claims) for fn in program.functions.values()),
            "filtered_sum_checks": program.filtered_count,
            "invariant_checks": program.invariant_count,
            "relation_checks": program.relation_count,
            "types": list(program.types),
            "revision": program.revision,
        }
    if args.action == "inspect":
        view = program.inspect(args.symbol)
        if args.edit:
            fields = EDIT_FIELDS_V2 if program.is_v2 else EDIT_FIELDS
            view = {key: view[key] for key in fields}
        if program.contract_problem:
            view.pop("ok")
            return {**program.contract_problem, "context": view}
        return view
    if args.action == "propose":
        candidate = program.propose(args.symbol, args.revision, args.body)
        with args.output.open("xb") as output:
            output.write(candidate.source.encode("utf-8"))
        return {
            "ok": True,
            "output": str(args.output),
            "revision": candidate.revision,
            "based_on": program.revision,
            "language": "AK0/0.21" if program.is_v2 else LANGUAGE,
            "symbol": args.symbol,
        }
    size = args.batch_size
    if size is not None:
        if not size.isascii() or not size.isdigit() or len(size) > 7:
            raise Diagnostic("BATCH_SIZE", "Expected a positive decimal batch size")
        size = int(size)
    simd = build_program(
        program, args.output, args.simd, args.cpu, args.layout, args.fusion, args.stream, size
    )
    layout = simd.pop("layout")
    fusion = simd.pop("fusion")
    stream = simd.pop("stream")
    batch = simd.pop("batch")
    return {
        "ok": True,
        "output": str(args.output),
        "simd": simd,
        "layout": layout,
        "fusion": fusion,
        "stream": stream,
        "batch": batch,
    }


if __name__ == "__main__":
    raise SystemExit(main())
