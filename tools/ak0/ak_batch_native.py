"""Emit bounded storage, ordered summary merges and one final publication."""


def merged_value(measure):
    field = measure["field"]
    suffix = f".f_{field}" if field else ""
    left = "a" + suffix
    right = "b" + suffix
    op = measure["op"]
    if op in ("sum", "length"):
        return f"{left}.checked_add({right})?"
    if op in ("min", "max"):
        return f"{left}.{op}({right})"
    if op == "first":
        return left
    if op == "last":
        return right
    raise AssertionError(op)


def merger(plan, result):
    if plan["parallel"]:
        # The existing closure/associativity proof applies to adjacent batches.
        body = f"k_{plan['combine']}(a,b)"
    elif result == "i64":
        body = merged_value(plan["outputs"][0])
    else:
        members = ", ".join(f"f_{o['field']}: {merged_value(o)}" for o in plan["outputs"])
        body = f"{result} {{ {members} }}"
    return f"fn ak_join(a:{result},b:{result})->Option<{result}> {{ Some({body}) }}"


def storage(layout, row):
    if layout["selected"] == "soa":
        fields = layout["stored_fields"]
        init = ", ".join(f"f_{key}:Vec::with_capacity(AK_CAP)" for key in fields)
        clear = " ".join(f"buf.f_{key}.clear();" for key in fields)
        return "AkInput", f"AkInput {{ {init} }}", "buf.view()", clear
    return f"Vec<{row}>", "Vec::with_capacity(AK_CAP)", "buf.as_slice()", "buf.clear();"


TRACE = r"""
    if trace {
        eprintln!(r#"{{"rows":{},"capacity":{},"batches":{},"tail":{},"peak_rows":{},"merges":{},"worker_chunks":{},"spawned":{}}}"#,
            ak_count,AK_CAP,batches,tail,peak,batches.saturating_sub(1),worker_chunks,spawned);
    }
"""


def batch_main(plan, capacity, layout, row, result, reader, setup, scan, checks, output):
    prelude, flags, read = reader
    ty, init, arg, clear = storage(layout, row)
    fail = r'println!("{{\"ok\":false,\"code\":\"PRECONDITION_FAILED\",\"source_length\":{},\"destination_length\":0,\"destination\":[]}}",ak_count);'
    if plan["parallel"]:
        call = f"""ak_counted({arg},k_{plan["leaf"]},k_{plan["combine"]},requested,false,|n,s|{{
            worker_chunks+=n as u64;spawned+=s as u64;
        }})"""
        fail = r'println!("{}",r#"{"ok":false,"code":"PRECONDITION_FAILED"}"#);'
        empty = "ak_usage()"  # Unreachable: the certified entry requires length > 0.
    else:
        call = f"k_{plan['entry']}({arg})"
        empty = call.replace("buf.", "ak_input.")
    return (
        prelude
        + merger(plan, result)
        + f"""
const AK_CAP:usize={capacity};
fn main() {{
    {flags}
    let mut ak_input:{ty}={init};
    let mut ak_count=0i64;
    let mut summary:Option<{result}>=None;
    let mut failed=false;
    let (mut batches,mut peak,mut worker_chunks,mut spawned)=(0u64,0usize,0u64,0u64);
    {setup}
    let mut flush=|buf:&mut {ty},admitted:bool| {{
        let rows=buf.len();
        if rows==0 {{return;}}
        if !admitted {{failed=true;}}
        if !failed {{
            let next={call};
            summary=match summary {{None=>Some(next),Some(prev)=>ak_join(prev,next)}};
            failed=summary.is_none();
            batches+=1;
            peak=peak.max(rows);
        }}
        {clear}
    }};
    let mut ak_accept=|value:{row}| {{
        ak_count=ak_count.checked_add(1).unwrap_or_else(||ak_usage());
        {scan}
        ak_input.push(value);
        if ak_input.len()==AK_CAP {{flush(&mut ak_input,{checks});}}
    }};
    {read}
    let tail=ak_input.len();
    let admitted={checks};
    if tail!=0 {{flush(&mut ak_input,admitted);}}
    if failed || !admitted {{ {fail} std::process::exit(2); }}
    let ak_record=match summary {{Some(s)=>s,None=>{empty}}};
    {TRACE}
    {output}
}}
"""
    )
