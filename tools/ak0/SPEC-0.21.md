# AK0/0.21 — scalar export modules

A top-level `export fn` selects v2. Other modules retain the 0.20 compiler and ABI v1. UTF-8 source, `//` line comments. In this EBNF, `list(X)` is one or more comma-separated items with an optional trailing comma.

```text
module = (record | function)+
record = 'struct' id '{' list(id ':' scalar) '}'
scalar = 'i64' | 'bool' | 'decimal96'
type = scalar | recordName
function = ['export'] 'fn' id '(' [list(id ':' type)] ')' '->' type ('requires' expr)* block
block = '{' body '}'
body = ('let' id '=' expr ';')* expr
expr = conjunction ('||' conjunction)*
conjunction = comparison ('&&' comparison)*
comparison = sum [('==' | '!=' | '<' | '<=' | '>' | '>=') sum]
sum = product (('+' | '-') product)*
product = unary (('*' | '/' | '%') unary)*
unary = ('-' | '!') unary | atom ('.' id)*
atom = integer | decimal | 'true' | 'false' | id | '(' expr ')'
     | id '(' [list(expr)] ')' | recordName '{' list(id ':' expr) '}'
     | conditional | 'try_overflow' block 'else' block
conditional = 'if' expr block 'else' (block | conditional)
decimal = digits ['.' digits] 'm'
```

Records are nominal, immutable and flat; initialize each field exactly once. No strings, slices, generics or recursive calls. `let` binds only the remaining body. Each `requires` must be bool and is checked at call time (false: status 1). Checking is not a proof of arithmetic safety.

Binary repetitions associate left. Comparisons do not chain. Numeric operands must have the same type; bool supports equality, inequality and logic. `!`, `&&`, `||` require bool. Evaluate left first and skip the right operand of `false &&` or `true ||`. `if` requires bool and evaluates only the selected branch. Both branches of `if` or `try_overflow` must have the same type, including when used inside arguments and field initializers.

`try_overflow` evaluates its first block once. Only status 4 from that block or its callees selects the fallback. Other failures propagate. The fallback runs outside this handler; an enclosing handler may catch its overflow. No implicit saturation or panic recovery.

Signed i64 addition, subtraction, multiplication and negation wrap. Division truncates toward zero; remainder has the dividend's sign or is zero. For both `/` and `%`, zero divisor gives 5 and MIN with -1 gives 1. Decimal `%` is a static error.

`decimal96` uses a 96-bit unsigned coefficient, sign and scale 0..28. Literals such as `-0.00m` preserve sign and scale. Arithmetic `+ - * /` uses the checked decimal runtime; comparisons are numeric. `decimal_from_i64(x)` is exact and infallible. `round(value, digits, mode)` accepts `to_even` or `away_from_zero` for midpoint ties. `has_max_decimals(value, digits)` tests representability at that precision, ignoring trailing zeros. Digits are i64 in 0..28.

## ABI and editor

`python ak0.py export SOURCE [--name NAME] -o DIR` emits a DLL, C header, C# bindings and `ak0.json` (`ak0.export.v2`). Revision is SHA-256 of source bytes; symbols are `ak0_v2_<first 16 revision hex digits>_<function>`. `library_sha256` identifies the linked DLL. All structs are public records in declaration order. Bool crosses as i64 (0/1); decimal words are lo, mid, hi, flags. Use the generated header for pointer arguments. The i32 status is 0 OK, 1 PRECONDITION_FAILED, 2 INVALID_BUFFER, 3 PANIC, 4 DECIMAL_OVERFLOW, 5 DIVIDE_BY_ZERO, 6 INVALID_DECIMAL. Read output only on success.

```text
python ak0.py inspect SOURCE SYMBOL --edit
python ak0.py propose SOURCE SYMBOL --revision REV (--body TEXT | --from-file PATH) -o NEW
python ak0.py propose-decls SOURCE --revision REV [--decls TEXT | --from-file PATH] [--remove NAME]... [--allow-abi-change] -o NEW
```

`inspect --edit` returns ok, language, revision, symbol, signature, body, exported, interfaces (direct callees) and records. `propose` replaces one body without outer braces. Files are UTF-8 (optional BOM); `-` reads stdin. `-o` also accepts `--output`.

`propose-decls` replaces complete declarations by name in place, appends new ones and removes named declarations. Each name may be edited once. Missing or stale revision: `STALE_REVISION`. The whole candidate must type-check, retain an export, produce a manifest and pass C# binding validation using the source stem. Additions and body-only edits need no override. Changing or removing a public signature or record requires `--allow-abi-change` (`ABI_CHANGE` otherwise). The flag does not bypass validation. Publication uses a staged hard link in the destination directory; the filesystem must support hard links. Existing paths including the source are never overwritten.

Success returns `ok`, `language`, `revision`, `based_on`, `output`, `abi_diff`. The diff lists names under `records_added`, `records_removed`, `records_changed`, `exports_added`, `exports_removed`, `exports_changed`. Revision-dependent symbol changes and private functions are not interface changes. Re-export after any source change.
