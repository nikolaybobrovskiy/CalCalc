"""Safe Rust input adapter: constant-size signed decimal and UTF-8 state."""

# Values are assembled in declaration order. Never retain a token or a line:
# leading zeros, malformed tokens and even a whole file on one line are legal
# tests of the space bound. Error slots refer to the first failed field.
from ak_parallel_native import PARALLEL_OPTIONS, PARALLEL_USAGE

SERIAL_USAGE = r"""
fn ak_usage()->! {
    eprintln!("expected --stdin or record arguments");
    std::process::exit(2)
}
"""
READER = r"""
fn ak_parse_error(slot:usize)->! {
    eprintln!("{}", AK_ERRORS[slot]);
    std::process::exit(2)
}
struct AkRow {
    fields: [i64;AK_WIDTH], slot:usize,
    negative:bool, signed:bool, digits:bool, magnitude:u64,
}
impl AkRow {
    fn new()->Self {
        Self {fields:[0;AK_WIDTH],slot:0,negative:false,signed:false,digits:false,magnitude:0}
    }
    fn feed(&mut self,c:char,accept:&mut impl FnMut([i64;AK_WIDTH]))->Result<(),usize> {
        if c.is_ascii_digit() {
            let d=(c as u8-b'0') as u64;
            self.magnitude=self.magnitude.checked_mul(10).and_then(|n|n.checked_add(d)).ok_or(self.slot)?;
            self.digits=true;
            return Ok(())
        }
        if (c=='+' || c=='-') && !self.digits && !self.signed {
            self.negative=c=='-';self.signed=true;
            return Ok(())
        }
        let end=c.is_whitespace();
        if end && self.slot==0 && !self.signed && !self.digits {return Ok(())}
        if (!end && c!=':') || !self.digits || self.magnitude>i64::MAX as u64 + self.negative as u64 {
            return Err(self.slot)
        }
        self.fields[self.slot]=if self.negative {-(self.magnitude as i128) as i64} else {self.magnitude as i64};
        self.slot+=1;
        self.negative=false;self.signed=false;self.digits=false;self.magnitude=0;
        if end {
            if self.slot!=AK_WIDTH {return Err(self.slot)}
            accept(self.fields);
            self.slot=0;
        } else if self.slot==AK_WIDTH {return Err(AK_WIDTH)}
        Ok(())
    }
}
fn ak_read(mut input:impl std::io::Read,mut accept:impl FnMut([i64;AK_WIDTH])) {
    let mut buf=[0u8;AK_BYTES];
    let mut carry=0;
    let mut row=AkRow::new();
    let mut failed=None;
    loop {
        let count=match input.read(&mut buf[carry..]) {
            Ok(n)=>n,
            Err(e) if e.kind()==std::io::ErrorKind::Interrupted=>continue,
            Err(_)=>ak_usage(),
        };
        if count==0 {
            if carry!=0 {ak_usage()}
            if let Some(i)=failed {ak_parse_error(i)}
            if let Err(i)=row.feed('\n',&mut accept) {ak_parse_error(i)}
            return
        }
        let end=carry+count;
        let (prefix,invalid)=match std::str::from_utf8(&buf[..end]) {
            Ok(text)=>(text,false),
            Err(e)=>(std::str::from_utf8(&buf[..e.valid_up_to()]).unwrap(),e.error_len().is_some()),
        };
        for c in prefix.chars() {
            // Buffered input decoded a whole line before parsing its numbers.
            // Preserve that error priority without retaining the line.
            if failed.is_none() {failed=row.feed(c,&mut accept).err();}
            if c=='\n' {if let Some(i)=failed {ak_parse_error(i)}}
        }
        if invalid {ak_usage()}
        let offset=prefix.len();
        carry=end-offset;
        buf.copy_within(offset..end,0);
    }
}
"""


def input_reader(plan, ty, parse, scalar_message="expected a signed integer", *, batch=False):
    fields = plan["fields"]
    if fields:
        errors = ["expected signed integer for " + f for f in fields] + ["too many record fields"]
        value = ty + " {" + ", ".join(f"f_{f}:ak_values[{i}]" for i, f in enumerate(fields)) + "}"
    else:
        errors = [scalar_message] * 2
        value = "ak_values[0]"
    messages = ", ".join(f'"{s}"' for s in errors)
    prelude = f"""
const AK_WIDTH:usize={max(1, len(fields))};
const AK_ERRORS:[&str;AK_WIDTH+1]=[{messages}];
const AK_BYTES:usize={plan["reader_bytes"]};
"""
    read = f"""
    if stdin {{
        if args.peek().is_some() {{ak_usage()}}
        ak_read(std::io::stdin().lock(),|ak_values|ak_accept({value}));
    }} else {{
        for arg in args {{ {parse} ak_accept(value); }}
    }}
"""
    if batch and plan["parallel"]:
        return prelude + PARALLEL_USAGE + READER, PARALLEL_OPTIONS, read
    prelude += SERIAL_USAGE + READER
    if batch:
        # Only the two supported options are special. In particular --2 stays
        # a malformed number, with the original field-specific diagnostic.
        flags = r"""
    let mut args=std::env::args().skip(1).peekable();
    let trace=args.next_if(|s|s=="--trace").is_some();
    let stdin=args.next_if(|s|s=="--stdin").is_some();
    let trace=trace || (stdin && args.next_if(|s|s=="--trace").is_some());
"""
        return prelude, flags, read
    flags = r"""
    let mut args=std::env::args().skip(1).peekable();
    let stdin=args.next_if(|s| s=="--stdin").is_some();"""
    return prelude, flags + read
