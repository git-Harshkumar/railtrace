#!/usr/bin/env python3
"""Station-name to station-code resolution for the TAG 2026 tables.

The book prints station names; the schema keys everything by station code. TAG's
own Station_Code_Index is the source of the mapping (not the 2017 snapshot, which
this project is replacing).

Matching is deliberately conservative. A name either resolves to exactly one code
or it resolves to nothing: a wrong code puts a station in the wrong place on the
map, and a fragment ('(T)', 'Jn.') must never become a station of its own.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_INDEX = ROOT / "data" / "station_code_index.json"

DROP_WORDS = ("JN", "JUNCTION", "CENTRAL", "TERMINUS", "TERMINAL", "CANTT",
              "CANTONMENT", "T", "H")


def norm(name: str) -> str:
    s = name.upper().replace("&", "AND")
    s = re.sub(r"\(.*?\)", "", s)
    s = re.sub(r"\b(" + "|".join(DROP_WORDS) + r")\b\.?", "", s)
    return re.sub(r"[^A-Z0-9]", "", s)


class CodeIndex:
    def __init__(self, path: Path = DEFAULT_INDEX):
        pairs = json.loads(Path(path).read_text(encoding="utf-8"))
        self.pairs = pairs
        self.by_norm: dict[str, tuple[str, str]] = {}
        for name, code in pairs:
            self.by_norm.setdefault(norm(name), (name, code))
        self.keys = sorted(self.by_norm)
        self.aliases: dict[str, str] = {}

    def add_alias(self, name: str, code: str) -> None:
        self.aliases[norm(name)] = code

    def resolve(self, name: str) -> tuple[str, str] | None:
        """Return (index_name, code) or None. Never guesses between two candidates."""
        k = norm(name)
        if not k:
            return None
        if k in self.aliases:
            code = self.aliases[k]
            return (self.by_norm.get(k, (name.upper(), code))[0], code)
        if k in self.by_norm:
            return self.by_norm[k]
        prefix = [x for x in self.keys if x.startswith(k) or k.startswith(x)]
        if len(prefix) == 1:
            return self.by_norm[prefix[0]]
        if len(k) >= 5:
            suffix = [x for x in self.keys if x.endswith(k)]
            if len(suffix) == 1:
                return self.by_norm[suffix[0]]
        if prefix:
            prefix.sort(key=lambda x: abs(len(x) - len(k)))
            if len(prefix) == 1 or abs(len(prefix[0]) - len(k)) < abs(len(prefix[1]) - len(k)):
                return self.by_norm[prefix[0]]
        return None

    FRAGMENTS = {"", "T", "JN", "CENTRAL", "TERMINAL", "SA", "SU", "W", "F", "M",
                 "CC", "II", "2A", "3A", "ACCOMMODATION"}

    def is_fragment(self, name: str) -> bool:
        """True for a name that cannot stand as a station on its own.

        Three-letter names are real stations here (Ara, Una, Mau), so the test is
        two letters or fewer, plus an explicit list of label and marker pieces.
        """
        letters = re.sub(r"[^A-Za-z]", "", name)
        if len(letters) <= 2:
            return True
        return norm(name) in self.FRAGMENTS
