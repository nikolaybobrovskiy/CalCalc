"""AK0/0.3 language frontend, static safety checkers, tooling, and Rust service emitter."""

from ak03.ast import LANGUAGE_V3
from ak03.parser import is_v3_source, parse_module

__all__ = ["LANGUAGE_V3", "is_v3_source", "parse_module"]
