"""Native ordered reducer for certified AK0 parallel plans, without external crates."""

import json

from ak_parallel import MAX_WORKERS, ROWS_PER_WORKER, checked_partitions, checked_trees


def runtime():
    # Emit the very schedules replayed by the checker, not a second Rust tree builder.
    trees = ",\n".join("&" + json.dumps(tree) for tree in checked_trees())
    return (
        f"const AK_MAX:usize={MAX_WORKERS};\nconst AK_GRAIN:usize={ROWS_PER_WORKER};\n"
        f"const AK_EXTRA:[[usize;AK_MAX];AK_MAX]={json.dumps(checked_partitions())};\n"
        f"const AK_TREES:[&[[usize;2]];AK_MAX]=[{trees}];\n" + SCHEDULER
    )


SCHEDULER = r"""
fn ak_count(rows:usize, requested:usize) -> usize {
    assert!(rows > 0);
    if requested != 0 { return requested.min(AK_MAX).min(rows); }
    let affordable = (rows / AK_GRAIN).min(AK_MAX);
    if affordable < 2 { return 1; }
    std::thread::available_parallelism().map_or(1, |n| n.get().min(affordable))
}

// Every view is borrowed and can be split at one common row boundary.
trait AkRows: Copy + Send {
    fn len(self) -> usize;
    fn split_at(self, n:usize) -> (Self, Self);
}
impl<T:Sync> AkRows for &[T] {
    fn len(self) -> usize { <[T]>::len(self) }
    fn split_at(self, n:usize) -> (Self, Self) { <[T]>::split_at(self, n) }
}
fn ak_parallel<R:AkRows,S:Send+Copy>(rows:R, batch:fn(R)->S, combine:fn(S,S)->S,
                                  requested:usize, trace:bool) -> S {
    ak_counted(rows,batch,combine,requested,trace,|_,_|{})
}
fn ak_counted<R:AkRows,S:Send+Copy>(rows:R,batch:fn(R)->S,combine:fn(S,S)->S,
                requested:usize,trace:bool,observe:impl FnOnce(usize,usize))->S {
    let n=ak_count(rows.len(), requested);
    if n==1 && !trace {observe(1,0);return batch(rows);}
    let width=rows.len()/n;
    let extra=rows.len()%n;
    let size = |i:usize| width + AK_EXTRA[extra][i];
    let tree=AK_TREES[n-1];
    let mut spawned=0;
    let result=if n==1 {batch(rows)} else {
        std::thread::scope(|scope| {
            let mut jobs=Vec::with_capacity(n-1);
            let mut remaining=rows;
            for i in 0..n-1 {
                let (chunk,tail)=remaining.split_at(size(i));
                remaining=tail;
                // On OS spawn failure compute just this chunk, in its own slot.
                let job=std::thread::Builder::new().spawn_scoped(scope, move || batch(chunk));
                jobs.push(match job {
                    Ok(handle)=>{spawned+=1; Ok(handle)},
                    Err(_)=>Err(batch(chunk)),
                });
            }
            // Caller participates. Never use completion order as input order.
            let last=batch(remaining);
            let mut states=Vec::with_capacity(n);
            for job in jobs {
                states.push(match job {
                    Ok(handle)=>handle.join().unwrap_or_else(|e|std::panic::resume_unwind(e)),
                    Err(local)=>local,
                });
            }
            states.push(last);
            for &[left,right] in tree {
                let value=combine(states[left],states[right]);
                states[left]=value;
            }
            states[0]
        })
    };
    observe(n,spawned);
    if trace {
        let lens:Vec<_>=(0..n).map(size).collect();
        eprintln!(r#"{{"rows":{},"chunks":{},"spawned":{},"lengths":{:?},"merges":{:?}}}"#,
                  rows.len(),n,spawned,lens,tree);
    }
    result
}
"""


def plan_kernel(name, params, result, plan):
    return (
        f"fn ak_plan_{name}({params}, requested:usize, trace:bool) -> {result} {{ "
        f"ak_parallel(v_{plan['input']}, k_{plan['batch']}, k_{plan['combine']}, requested, trace) }}"
    )


def read_records(parse):
    return rf"""
    let mut accept=|arg:&str| {{ {parse} }};
    if stdin {{
        if args.peek().is_some() {{ak_usage()}}
        for line in std::io::stdin().lock().lines() {{
            for arg in line.unwrap_or_else(|_|ak_usage()).split_whitespace() {{accept(arg);}}
        }}
    }} else {{for arg in args {{accept(&arg);}}}}
"""


PARALLEL_USAGE = r"""
fn ak_usage()->! {
    eprintln!("expected [--trace] [--workers 1..={}] (--stdin | records...)",AK_MAX);
    std::process::exit(2)
}
"""
PARALLEL_OPTIONS = r"""
    let mut args=std::env::args().skip(1).peekable();
    let (mut trace,mut stdin,mut requested)=(false,false,0usize);
    while args.peek().map_or(false, |s| s.starts_with("--")) {
        match args.next().unwrap().as_str() {
            "--trace" if !trace => trace=true,
            "--stdin" if !stdin => stdin=true,
            "--workers" if requested==0 => {
                requested=args.next().and_then(|v|v.parse::<usize>().ok())
                    .filter(|n|(1..=AK_MAX).contains(n)).unwrap_or_else(||ak_usage());
            },
            _=>ak_usage(),
        }
    }
"""


def parallel_driver(name, storage, input_arg, setup, parse, checks, output):
    # This boundary validates all rows and wide sums before starting any thread.
    return rf"""
{PARALLEL_USAGE}
fn main() {{
    use std::io::BufRead;
{PARALLEL_OPTIONS}
    let mut ak_input={storage};
    {setup}
    {read_records(parse)}
    if !({checks}) {{
        println!("{{}}",r#"{{"ok":false,"code":"PRECONDITION_FAILED"}}"#);
        std::process::exit(2);
    }}
    let ak_record=if requested==0 && !trace {{ k_{name}({input_arg}) }} else {{
        ak_plan_{name}({input_arg}, requested, trace)
    }};
    {output}
}}
"""
