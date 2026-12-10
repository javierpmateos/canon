#!/usr/bin/env python3
"""Mutation testing for Aiken validators.

Every check in a validator should be guarded by at least one test that fails
when the check is weakened. This tool weakens the checks one at a time
(a "mutant"), runs `aiken check`, and reports mutants that SURVIVE: rules of
the contract that no test protects.

Only code inside `validator ... { }` blocks is mutated; test code is left alone.
The original file is always restored, even on Ctrl-C.

Usage (from the project root):
    python3 security/mutate.py on-chain/validators/giftcard.ak
    python3 security/mutate.py on-chain/validators/*.ak --aiken "npx -y @aiken-lang/aiken@1.1.24"

Exit code: 0 if no mutant survived, 1 otherwise.
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Mutant:
    file: Path
    line_no: int  # 1-based
    operator: str
    original: str
    mutated: str


# ---------------------------------------------------------------- mutation operators

COMPARISON_SWAPS = [
    (" == ", " != "),
    (" != ", " == "),
    (" >= ", " > "),
    (" <= ", " < "),
    (" > ", " >= "),
    (" < ", " <= "),
]


def split_top_level_and(expr: str) -> list[str] | None:
    """Split `a && b && c` at top level (outside parentheses). None if no &&."""
    parts, depth, start, i = [], 0, 0, 0
    while i < len(expr):
        c = expr[i]
        if c in "([{":
            depth += 1
        elif c in ")]}":
            depth -= 1
        elif depth == 0 and expr.startswith(" && ", i):
            parts.append(expr[start:i])
            start = i + 4
            i += 3
        i += 1
    parts.append(expr[start:])
    return parts if len(parts) > 1 else None


def mutants_for_line(line: str) -> list[tuple[str, str]]:
    """Return (operator, mutated_line) pairs for one source line."""
    out: list[tuple[str, str]] = []
    code = line.split("//", 1)[0]
    if not code.strip():
        return out
    indent = code[: len(code) - len(code.lstrip())]
    body = code.strip()

    # 1. Drop one operand of a top-level `&&` chain (keeping a `Pattern ->` prefix).
    arm = re.match(r"^([A-Z]\w*(?:\([^)]*\))? -> )", body)
    prefix, expr = (arm.group(1), body[arm.end():]) if arm else ("", body)
    parts = split_top_level_and(expr)
    if parts:
        for k in range(len(parts)):
            kept = [p for j, p in enumerate(parts) if j != k]
            out.append((f"drop-and-operand-{k + 1}", indent + prefix + " && ".join(kept)))

    # 2. Swap comparison operators (one occurrence at a time).
    for a, b in COMPARISON_SWAPS:
        start = 0
        while (idx := body.find(a, start)) != -1:
            out.append((f"swap '{a.strip()}'→'{b.strip()}'", indent + body[:idx] + b + body[idx + len(a):]))
            start = idx + len(a)

    # 3. Replace a whole boolean comparison `x == y` by True.
    for m in re.finditer(r"[\w.\[\]()_-]+ (==|!=|>=|<=|>|<) [\w.\[\]()#\"_-]+", body):
        out.append(("comparison→True", indent + body[: m.start()] + "True" + body[m.end():]))

    # 4. Off-by-one on integer literals that appear in comparisons.
    if re.search(r"(==|!=|>=|<=|>|<)", body):
        for m in re.finditer(r"(?<![\w#])(-?\d+)(?![\w])", body):
            n = int(m.group(1))
            out.append((f"literal {n}→{n + 1}", indent + body[: m.start()] + str(n + 1) + body[m.end():]))

    # 5b. A clause of a multi-line `and { ... }` / `or { ... }` block becomes
    #     True (inside `and`) — the clause is no longer checked.
    if body.endswith(",") and not re.match(r"^(let|expect|when|fn|use|pub|//|[A-Z]\w*\s*\{|\.\.)", body) and ":" not in body.split("(")[0]:
        out.append(("clause→True", indent + "True,"))

    # 5a. Drop a boolean negation `!x` (e.g. `!settings.pause_protocol`).
    for m in re.finditer(r"(?<![!=<>])!(?=[A-Za-z_(])", body):
        out.append(("drop-negation", indent + body[: m.start()] + body[m.end():]))

    # 5. `fail` in a handler body (usually `else`) becomes `True`.
    if body == "fail":
        out.append(("fail→True", indent + "True"))

    # 6. A list.find/any/has guard over a list becomes vacuous (searches an empty
    #    list of the same type, so the code still type-checks).
    m6 = re.match(r"^(list\.(?:find|any|has)\()([\w.]+)(,)", body)
    if m6:
        out.append(("guard→vacuous", indent + m6.group(1) + f"list.take({m6.group(2)}, 0)" + body[m6.end(2):]))

    # dedupe, drop no-ops
    seen, uniq = set(), []
    for op, m in out:
        if m != indent + body and m not in seen:
            seen.add(m)
            uniq.append((op, m))
    return uniq


def validator_lines(src: list[str]) -> list[int]:
    """0-based indexes of lines inside `validator ... { }` blocks.

    Handles parameters that span several lines: a block ends when its braces
    balance again after its first `{`.
    """
    idxs: list[int] = []
    inside, depth, opened = False, 0, False
    for i, line in enumerate(src):
        code = line.split("//", 1)[0]
        if not inside and re.match(r"\s*validator\b", code):
            inside, depth, opened = True, 0, False
        if inside:
            idxs.append(i)
            depth += code.count("{") - code.count("}")
            opened = opened or "{" in code
            if opened and depth <= 0:
                inside = False
    return idxs


WHOLE_FILE = False


def collect(file: Path) -> list[Mutant]:
    src = file.read_text().splitlines()
    out = []
    lines = range(len(src)) if WHOLE_FILE or file.parent.name == "lib" or "/lib/" in str(file) else validator_lines(src)
    for i in lines:
        for op, mutated in mutants_for_line(src[i]):
            out.append(Mutant(file, i + 1, op, src[i].strip(), mutated))
    return out


# ---------------------------------------------------------------- running

def run_check(aiken: list[str], project: Path, timeout: int) -> tuple[str, str]:
    """Return (verdict, detail): 'pass' | 'tests-failed' | 'compile-error' | 'timeout'."""
    try:
        p = subprocess.run(aiken + ["check"], cwd=project, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return "timeout", ""
    text = p.stdout + p.stderr
    summary = None
    if "{" in text:
        try:
            summary, _ = json.JSONDecoder().raw_decode(text[text.index("{"):])
        except ValueError:
            summary = None
    if p.returncode == 0:
        return "pass", ""
    if summary and isinstance(summary, dict) and "summary" in summary:
        failed = [
            t["title"]
            for m in summary.get("modules", [])
            for t in m.get("tests", [])
            if t.get("status") != "pass"
        ]
        return "tests-failed", ", ".join(failed[:4]) + (" …" if len(failed) > 4 else "")
    return "compile-error", text.strip().splitlines()[-1][:160] if text.strip() else ""


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="+", type=Path)
    ap.add_argument("--project", type=Path, default=None, help="Aiken project dir (default: the file's on-chain root)")
    ap.add_argument("--aiken", default="aiken", help="command to run aiken (default: aiken)")
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--report", type=Path, default=Path("security/mutation-report.md"))
    ap.add_argument("--start", type=int, default=1, help="first mutant to run (1-based), to split long runs")
    ap.add_argument("--limit", type=int, default=0, help="run at most this many mutants (0 = all)")
    ap.add_argument("--skip-baseline", action="store_true", help="assume the unmodified suite passes (for split runs)")
    ap.add_argument("--list", action="store_true", help="only list the mutants")
    ap.add_argument("--whole-file", action="store_true", help="mutate every line, not only validator blocks (files under lib/ always are)")
    args = ap.parse_args()
    global WHOLE_FILE
    WHOLE_FILE = args.whole_file

    aiken = shlex.split(args.aiken)
    mutants: list[Mutant] = []
    for f in args.files:
        mutants += collect(f.resolve())
    if not mutants:
        print("No mutation points found inside validator blocks.")
        return 0

    total = len(mutants)
    if args.list:
        for n, m in enumerate(mutants, 1):
            print(f"{n:>3} {m.file.name}:{m.line_no} {m.operator}: {m.mutated.strip()}")
        return 0
    mutants = mutants[args.start - 1 :]
    if args.limit:
        mutants = mutants[: args.limit]
    print(f"Running mutants {args.start}..{args.start + len(mutants) - 1} of {total}")

    project = (args.project or next(p for p in mutants[0].file.parents if (p / "aiken.toml").exists())).resolve()

    verdict, detail = "pass", ""
    if not args.skip_baseline:
        print(f"Baseline: running the unmodified test suite in {project} …")
        verdict, detail = run_check(aiken, project, args.timeout)
    if verdict != "pass":
        print(f"Baseline must pass before mutating ({verdict}: {detail}).")
        return 2

    results: list[tuple[Mutant, str, str]] = []
    originals = {m.file: m.file.read_text() for m in mutants}

    # A kill (SIGTERM/SIGHUP) must still restore the sources: turn it into an
    # exception so the `finally` below runs.
    def _interrupted(signum, _frame):
        raise KeyboardInterrupt(f"signal {signum}")

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _interrupted)
    t0 = time.time()
    try:
        for n, m in enumerate(mutants, 1):
            lines = originals[m.file].splitlines(keepends=True)
            nl = "\n" if lines[m.line_no - 1].endswith("\n") else ""
            lines[m.line_no - 1] = m.mutated + nl
            m.file.write_text("".join(lines))
            verdict, detail = run_check(aiken, project, args.timeout)
            m.file.write_text(originals[m.file])
            label = {"pass": "SURVIVED", "tests-failed": "killed", "compile-error": "invalid", "timeout": "timeout"}[verdict]
            results.append((m, label, detail))
            print(f"[{args.start + n - 1:>3}/{total}] {label:8} {m.file.name}:{m.line_no} {m.operator}", flush=True)
    finally:
        for f, text in originals.items():
            f.write_text(text)

    killed = sum(1 for _, l, _ in results if l == "killed")
    survived = [r for r in results if r[1] == "SURVIVED"]
    valid = killed + len(survived)
    score = 100.0 * killed / valid if valid else 100.0

    lines = [
        "# Mutation report",
        "",
        f"- Mutants: {len(results)} ({valid} valid, {len(results) - valid} invalid or timed out)",
        f"- Killed: {killed} · Survived: {len(survived)} · **Score: {score:.1f}%**",
        f"- Time: {time.time() - t0:.0f} s",
        "",
        "A surviving mutant is a weakened rule that every test still accepts: either a missing test or a redundant check.",
        "",
        "| Result | Location | Operator | Original | Mutant | Tests that caught it |",
        "|---|---|---|---|---|---|",
    ]
    for m, label, detail in results:
        lines.append(
            f"| {label} | `{m.file.name}:{m.line_no}` | {m.operator} | `{m.original}` | `{m.mutated.strip()}` | {detail if label == 'killed' else ''} |"
        )
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text("\n".join(lines) + "\n")

    print(f"\nScore {score:.1f}% — {killed} killed, {len(survived)} survived, {len(results) - valid} invalid. Report: {args.report}")
    for m, _, _ in survived:
        print(f"  SURVIVED {m.file.name}:{m.line_no} [{m.operator}]  {m.original}  →  {m.mutated.strip()}")
    return 1 if survived else 0


if __name__ == "__main__":
    sys.exit(main())
