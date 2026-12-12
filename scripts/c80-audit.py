#!/usr/bin/env python3
"""Measure c80 CLI effectiveness from agent transcripts (AGY and Claude Code) and c80 stats snapshots.

Adapted from ~/work/celeriant/celeriant-db-bots/scripts/c80-audit.py.

Answers the operational questions c80 stats alone cannot see:
  1. Substitution ratio: c80 navigation calls vs raw source reads and grep/rg calls.
  2. Decision-without-grep rate: how often a c80 call is NOT followed within 3 turns by
     a confirmation read_file/Read or rg/grep on the same target file or symbol.
  3. Direct-to-edit confidence rate: how often an edit to a source file happens straight
     after c80 without an intervening raw read_file/rg on that file.
  4. Context and token economics: turns, peak context tokens, uncached input, cache read, output.

Usage:
  scripts/c80-audit.py --transcript <file.jsonl>... [--stats <c80-stats.json>...] [--label <name>] [--json]
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

CODE_EXTS = (".rs", ".ts", ".tsx", ".js", ".jsx", ".go", ".py", ".cs")
NAV_VERBS = ("outline", "shape", "body", "pack", "callers", "refs", "find")
ALL_C80_VERBS = NAV_VERBS + ("verify", "warm", "status", "stats", "stop", "skill")
DOUBLE_READ_WINDOW = 3


def strip_json_str(val: Any) -> str:
    if isinstance(val, str):
        s = val.strip()
        if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
            try:
                decoded = json.loads(s)
                if isinstance(decoded, str):
                    return decoded
            except json.JSONDecodeError:
                pass
        return s
    return ""


def is_code_path(path: str) -> bool:
    clean = path.split("::")[0].split(":")[0].strip()
    return any(clean.endswith(ext) for ext in CODE_EXTS)


def basename_key(path: str) -> str:
    clean = path.split("::")[0].split(":")[0].strip().rstrip("/")
    return Path(clean).name if clean else ""


def extract_c80_calls(cmd: str) -> list[tuple[str, set[str], set[str], str]]:
    """Return list of (verb, file_keys, symbols, raw_segment) from a shell command string."""
    out: list[tuple[str, set[str], set[str], str]] = []
    # Split shell chains coarsely so `c80 a && c80 b` records both.
    segments = re.split(r"\s*(?:&&|\|\||;|\n)\s*", cmd)
    for seg in segments:
        seg = seg.strip()
        if not seg:
            continue
        try:
            tokens = shlex.split(seg)
        except ValueError:
            tokens = seg.split()
        # Skip leading env assignments (e.g. C80_AGENT_ID=x c80 ...)
        idx = 0
        while idx < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[idx]):
            idx += 1
        if idx >= len(tokens):
            continue
        bin_name = Path(tokens[idx]).name
        if bin_name != "c80":
            continue
        if idx + 1 >= len(tokens):
            continue
        verb = tokens[idx + 1]
        if verb not in ALL_C80_VERBS:
            continue
        files: set[str] = set()
        syms: set[str] = set()
        skip_next = False
        for tok in tokens[idx + 2 :]:
            if skip_next:
                skip_next = False
                continue
            if tok in ("--root", "--lang", "--budget", "--depth", "--max-lines", "--max-types", "--max-callers", "--max-refs", "--max-results", "--context", "--match", "--kind", "--wait-ready", "--actor", "--since", "--recent"):
                skip_next = True
                continue
            if tok == "--file":
                skip_next = False
                continue
            if tok.startswith("-"):
                continue
            if "::" in tok:
                fpart, spart = tok.split("::", 1)
                if is_code_path(fpart):
                    files.add(basename_key(fpart))
                for part in spart.split("::"):
                    clean = re.sub(r"[^A-Za-z0-9_]", "", part)
                    if len(clean) >= 3:
                        syms.add(clean)
            elif is_code_path(tok):
                files.add(basename_key(tok))
            elif verb == "shape":
                clean = re.sub(r"[^A-Za-z0-9_]", "", tok.split(".")[-1])
                if len(clean) >= 3:
                    syms.add(clean)
        out.append((verb, files, syms, seg[:140]))
    return out


def extract_grep_calls(cmd: str) -> list[tuple[set[str], set[str], str]]:
    """Detect rg/grep calls over code files inside shell commands."""
    out: list[tuple[set[str], set[str], str]] = []
    segments = re.split(r"\s*(?:&&|\|\||;|\n)\s*", cmd)
    for seg in segments:
        seg = seg.strip()
        if not seg:
            continue
        try:
            tokens = shlex.split(seg)
        except ValueError:
            tokens = seg.split()
        idx = 0
        while idx < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", tokens[idx]):
            idx += 1
        if idx >= len(tokens):
            continue
        bin_name = Path(tokens[idx]).name
        if bin_name not in ("rg", "grep", "egrep", "fgrep"):
            continue
        # Ignore grep piping log/transcript/doc-slop checks that do not touch source trees
        if any(s in seg for s in ("gate-full", "SLOP", ".log", "sessions/", "human.md", "docs/", "baselines/", "Cargo.toml")):
            if not any(s in seg for s in ("celeriant_core/src", ".rs", "shard/", "disk/")):
                continue
        files: set[str] = set()
        syms: set[str] = set()
        pattern_seen = False
        skip_next = False
        for tok in tokens[idx + 1 :]:
            if skip_next:
                skip_next = False
                continue
            if tok in ("-A", "-B", "-C", "-m", "-g", "--glob", "--include", "--exclude", "-t", "--type"):
                skip_next = True
                continue
            if tok.startswith("-"):
                continue
            if not pattern_seen:
                pattern_seen = True
                for word in re.findall(r"[A-Za-z_][A-Za-z0-9_]{2,}", tok):
                    syms.add(word)
            else:
                if is_code_path(tok):
                    files.add(basename_key(tok))
                elif tok.endswith(".rs"):
                    files.add(basename_key(tok))
        out.append((files, syms, seg[:140]))
    return out


@dataclass
class Event:
    turn: int
    kind: str  # c80_nav | c80_other | raw_read | raw_grep | code_edit
    verb: str
    files: set[str]
    syms: set[str]
    detail: str
    windowed: bool = False
    lines_read: int | None = None


@dataclass
class Audit:
    label: str
    turns: int = 0
    input_tokens: int = 0
    cache_read_tokens: int = 0
    output_tokens: int = 0
    peak_context_tokens: int = 0
    events: list[Event] = field(default_factory=list)
    c80_by_verb: dict[str, int] = field(default_factory=dict)


def parse_transcript(path: Path, audit: Audit) -> None:
    with path.open(encoding="utf-8", errors="replace") as fh:
        for raw_line in fh:
            raw_line = raw_line.strip()
            if not raw_line:
                continue
            try:
                rec = json.loads(raw_line)
            except json.JSONDecodeError:
                continue

            # Format A: Antigravity CLI transcript.jsonl
            if rec.get("type") == "PLANNER_RESPONSE":
                audit.turns += 1
                inp = int(rec.get("input_tokens") or 0)
                cread = int(rec.get("cache_read_tokens") or 0)
                outp = int(rec.get("output_tokens") or 0)
                audit.input_tokens += inp
                audit.cache_read_tokens += cread
                audit.output_tokens += outp
                ctx = inp + cread
                if ctx > audit.peak_context_tokens:
                    audit.peak_context_tokens = ctx
                for tc in rec.get("tool_calls") or []:
                    name = tc.get("name", "")
                    args = tc.get("args") or {}
                    ingest_tool(audit, name, args)
                continue

            # Format B: Claude Code session jsonl
            if rec.get("type") == "assistant" and isinstance(rec.get("message"), dict):
                msg = rec["message"]
                usage = msg.get("usage") or {}
                if usage:
                    audit.turns += 1
                    inp = int(usage.get("input_tokens") or 0) + int(usage.get("cache_creation_input_tokens") or 0)
                    cread = int(usage.get("cache_read_input_tokens") or 0)
                    outp = int(usage.get("output_tokens") or 0)
                    audit.input_tokens += inp
                    audit.cache_read_tokens += cread
                    audit.output_tokens += outp
                    ctx = inp + cread
                    if ctx > audit.peak_context_tokens:
                        audit.peak_context_tokens = ctx
                content = msg.get("content")
                if isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and block.get("type") == "tool_use":
                            ingest_tool(audit, block.get("name", ""), block.get("input") or {})


def ingest_tool(audit: Audit, name: str, args: dict[str, Any]) -> None:
    turn = audit.turns
    if name in ("read_file", "Read"):
        path = strip_json_str(args.get("Path") or args.get("file_path") or "")
        if is_code_path(path):
            start = args.get("StartLine") or args.get("offset")
            end = args.get("EndLine")
            limit = args.get("limit")
            windowed = False
            lines_read: int | None = None
            try:
                if start is not None and end is not None:
                    lines_read = max(0, int(str(end).strip('"')) - int(str(start).strip('"')) + 1)
                    windowed = int(str(start).strip('"')) > 1 or lines_read <= 120
                elif limit is not None:
                    lines_read = max(0, int(str(limit).strip('"')))
                    windowed = lines_read <= 120
            except ValueError:
                pass
            audit.events.append(Event(turn, "raw_read", name, {basename_key(path)}, set(), path, windowed, lines_read))
    elif name in ("edit_file", "Edit", "write_file", "Write"):
        path = strip_json_str(args.get("Path") or args.get("file_path") or "")
        if is_code_path(path):
            audit.events.append(Event(turn, "code_edit", name, {basename_key(path)}, set(), path))
    elif name == "Grep":
        pat = strip_json_str(args.get("pattern") or "")
        path = strip_json_str(args.get("path") or "")
        files = {basename_key(path)} if is_code_path(path) else set()
        syms = set(re.findall(r"[A-Za-z_][A-Za-z0-9_]{2,}", pat))
        audit.events.append(Event(turn, "raw_grep", "Grep", files, syms, f"Grep {pat} {path}"[:140]))
    elif name in ("run_command", "Bash"):
        cmd = strip_json_str(args.get("CommandLine") or args.get("command") or "")
        for verb, files, syms, seg in extract_c80_calls(cmd):
            audit.c80_by_verb[verb] = audit.c80_by_verb.get(verb, 0) + 1
            kind = "c80_nav" if verb in NAV_VERBS else "c80_other"
            audit.events.append(Event(turn, kind, verb, files, syms, seg))
        for files, syms, seg in extract_grep_calls(cmd):
            audit.events.append(Event(turn, "raw_grep", "shell-grep", files, syms, seg))


def summarize(audit: Audit, stats_files: list[Path]) -> dict[str, Any]:
    c80_nav_events = [e for e in audit.events if e.kind == "c80_nav"]
    raw_reads = [e for e in audit.events if e.kind == "raw_read"]
    raw_greps = [e for e in audit.events if e.kind == "raw_grep"]
    code_edits = [e for e in audit.events if e.kind == "code_edit"]

    # 1. Decision-without-grep / double-read check (within DOUBLE_READ_WINDOW turns)
    double_reads: list[dict[str, Any]] = []
    for i, ev in enumerate(audit.events):
        if ev.kind != "c80_nav":
            continue
        matched = None
        for nxt in audit.events[i + 1 :]:
            if nxt.turn - ev.turn > DOUBLE_READ_WINDOW:
                break
            if nxt.kind not in ("raw_read", "raw_grep"):
                continue
            file_hit = bool(ev.files & nxt.files)
            sym_hit = bool(ev.syms & nxt.syms)
            if file_hit or sym_hit:
                matched = {
                    "c80_turn": ev.turn,
                    "c80_cmd": ev.detail,
                    "followup_turn": nxt.turn,
                    "followup_kind": nxt.kind,
                    "followup_detail": nxt.detail,
                    "overlap": sorted((ev.files & nxt.files) | (ev.syms & nxt.syms)),
                }
                break
        if matched:
            double_reads.append(matched)

    nav_count = len(c80_nav_events)
    clean_decisions = nav_count - len(double_reads)

    # 2. Direct-to-edit confidence check (look back over history per file before each code_edit)
    c80_only_edits = 0
    c80_plus_raw_edits = 0
    raw_only_edits = 0
    for i, ev in enumerate(audit.events):
        if ev.kind != "code_edit" or not ev.files:
            continue
        target_file = next(iter(ev.files))
        saw_c80 = False
        saw_raw_after_c80 = False
        saw_raw_any = False
        for prev in audit.events[:i]:
            if target_file not in prev.files:
                continue
            if prev.kind == "c80_nav":
                saw_c80 = True
                saw_raw_after_c80 = False
            elif prev.kind in ("raw_read", "raw_grep"):
                saw_raw_any = True
                if saw_c80:
                    saw_raw_after_c80 = True
        if saw_c80 and not saw_raw_after_c80:
            c80_only_edits += 1
        elif saw_c80 and saw_raw_after_c80:
            c80_plus_raw_edits += 1
        elif saw_raw_any:
            raw_only_edits += 1
        else:
            raw_only_edits += 1

    # 3. Optional c80 stats --json snapshots
    daemon_snapshots = []
    for sf in stats_files:
        try:
            daemon_snapshots.append({"file": str(sf), "data": json.loads(sf.read_text(encoding="utf-8"))})
        except (OSError, json.JSONDecodeError) as exc:
            daemon_snapshots.append({"file": str(sf), "error": str(exc)})

    raw_nav_total = len(raw_reads) + len(raw_greps)
    windowed_reads = [e for e in raw_reads if e.windowed]
    full_reads = [e for e in raw_reads if not e.windowed]
    windowed_lines = sum(e.lines_read for e in windowed_reads if e.lines_read is not None)
    sub_ratio = (nav_count / (nav_count + raw_nav_total)) if (nav_count + raw_nav_total) else None
    decision_no_grep_rate = (clean_decisions / nav_count) if nav_count else None
    total_edits = len(code_edits)
    direct_edit_rate = (c80_only_edits / total_edits) if total_edits else None

    return {
        "label": audit.label,
        "turns": audit.turns,
        "tokens": {
            "uncached_input": audit.input_tokens,
            "cache_read": audit.cache_read_tokens,
            "output": audit.output_tokens,
            "peak_context": audit.peak_context_tokens,
        },
        "navigation": {
            "c80_nav_calls": nav_count,
            "c80_by_verb": audit.c80_by_verb,
            "raw_code_reads": len(raw_reads),
            "raw_full_reads": len(full_reads),
            "raw_windowed_reads": len(windowed_reads),
            "raw_windowed_lines": windowed_lines,
            "raw_code_greps": len(raw_greps),
            "substitution_ratio": round(sub_ratio, 3) if sub_ratio is not None else None,
            "double_reads": len(double_reads),
            "decision_without_grep_rate": round(decision_no_grep_rate, 3) if decision_no_grep_rate is not None else None,
            "double_read_examples": double_reads[:10],
        },
        "edits": {
            "total_code_edits": total_edits,
            "c80_only_before_edit": c80_only_edits,
            "c80_plus_raw_before_edit": c80_plus_raw_edits,
            "raw_only_before_edit": raw_only_edits,
            "direct_to_edit_confidence_rate": round(direct_edit_rate, 3) if direct_edit_rate is not None else None,
        },
        "daemon_stats_snapshots": daemon_snapshots,
    }


def fmt_pct(val: float | None) -> str:
    return "n/a" if val is None else f"{val * 100:.1f}%"


def print_text(report: dict[str, Any]) -> None:
    nav = report["navigation"]
    ed = report["edits"]
    tok = report["tokens"]
    print(f"== c80-audit: {report['label']}")
    print(
        f"turns={report['turns']}  peak_ctx={tok['peak_context']:,}  "
        f"uncached_in={tok['uncached_input']:,}  cache_read={tok['cache_read']:,}  out={tok['output']:,}"
    )
    print(
        f"nav: c80={nav['c80_nav_calls']} ({nav['c80_by_verb']})  "
        f"raw_reads={nav['raw_code_reads']} (full={nav['raw_full_reads']}, windowed={nav['raw_windowed_reads']} [{nav['raw_windowed_lines']}L])  "
        f"raw_greps={nav['raw_code_greps']}  substitution={fmt_pct(nav['substitution_ratio'])}"
    )
    print(
        f"confidence: decision_without_grep={fmt_pct(nav['decision_without_grep_rate'])} "
        f"(double_reads={nav['double_reads']}/{nav['c80_nav_calls']})  "
        f"direct_to_edit={fmt_pct(ed['direct_to_edit_confidence_rate'])} "
        f"(c80_only={ed['c80_only_before_edit']}, c80+raw={ed['c80_plus_raw_before_edit']}, raw_only={ed['raw_only_before_edit']})"
    )
    if nav["double_read_examples"]:
        print("double-read / confirmation-grep examples:")
        for ex in nav["double_read_examples"]:
            print(
                f"  t{ex['c80_turn']} `{ex['c80_cmd']}` -> t{ex['followup_turn']} {ex['followup_kind']} "
                f"`{ex['followup_detail']}` (overlap={ex['overlap']})"
            )
    if report["daemon_stats_snapshots"]:
        print(f"daemon_stats_snapshots: {len(report['daemon_stats_snapshots'])} file(s)")


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--transcript", action="append", required=True, help="Path to AGY or Claude Code jsonl transcript")
    ap.add_argument("--stats", action="append", default=[], help="Optional c80 stats --json snapshot file")
    ap.add_argument("--label", default="session", help="Phase or card label")
    ap.add_argument("--json", action="store_true", help="Emit JSON summary")
    args = ap.parse_args(argv)

    audit = Audit(label=args.label)
    for tpath in args.transcript:
        p = Path(tpath)
        if not p.is_file():
            print(f"c80-audit: transcript not found: {p}", file=sys.stderr)
            return 2
        parse_transcript(p, audit)

    report = summarize(audit, [Path(s) for s in args.stats])
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print_text(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
