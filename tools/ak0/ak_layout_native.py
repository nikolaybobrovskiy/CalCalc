"""Safe Rust storage for verified projections. Only the driver owns vectors."""


def column_types(plan, *, parallel):
    fields = plan["columns"]
    first = fields[0]
    vectors = ", ".join(f"f_{f}: Vec<i64>" for f in fields)
    slices = ", ".join(f"f_{f}: &'a [i64]" for f in fields)
    row = ", ".join(f"f_{f}: i64" for f in fields)
    push = " ".join(f"self.f_{f}.push(value.f_{f});" for f in fields)
    check = " ".join(f"assert_eq!(self.f_{f}.len(),self.len());" for f in fields[1:])
    borrow = ", ".join(f"f_{f}: &self.f_{f}" for f in fields)
    read = ", ".join(f"f_{f}: self.f_{f}[i]" for f in fields)
    return f"""
#[derive(Default)] struct AkInput {{ {vectors} }}
#[derive(Clone, Copy)] struct AkColumns<'a> {{ {slices} }}
struct AkProjected {{ {row} }}
impl AkInput {{
    fn push(&mut self, value: t_{plan["record"]}) {{ {push} }}
    fn len(&self)->usize {{ self.f_{first}.len() }}
    fn view(&self)->AkColumns<'_> {{ {check} AkColumns {{ {borrow} }} }}
}}
impl AkColumns<'_> {{
    fn len(self)->usize {{ self.f_{first}.len() }}
    fn at(self,i:usize)->AkProjected {{ AkProjected {{ {read} }} }}
}}
""" + (column_splits(fields) if parallel else "")


def column_splits(fields):
    left = ", ".join(f"f_{f}: &self.f_{f}[..n]" for f in fields)
    right = ", ".join(f"f_{f}: &self.f_{f}[n..]" for f in fields)
    return f"""
impl AkRows for AkColumns<'_> {{
    fn len(self)->usize {{ AkColumns::len(self) }}
    fn split_at(self, n:usize)->(Self,Self) {{
        (Self {{ {left} }}, Self {{ {right} }})
    }}
}}
"""
