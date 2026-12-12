#!/usr/bin/env python3
"""Replay the Mesh proof modules and check each public theorem's dependencies."""

from pathlib import Path
import re
import subprocess
import sys


PROJECT = Path(__file__).resolve().parents[1]
PROPEXT = {"propext"}
WITH_QUOTIENTS = PROPEXT | {"Quot.sound"}
WITH_CHOICE = WITH_QUOTIENTS | {"Classical.choice"}

REDEMPTION = {
    "rejected_preserves_state": WITH_CHOICE,
    "retry_preserves_state": WITH_CHOICE,
    "award_records_claim": WITH_CHOICE,
    "existing_event_blocks_award": WITH_CHOICE,
    "existing_subject_blocks_award": WITH_CHOICE,
    "committed_exact_replay": WITH_CHOICE,
    "matching_rows_preserve_redemption_decision": WITH_CHOICE,
}
STREAM = {
    "admit_iff": PROPEXT,
    "no_replay": WITH_QUOTIENTS,
    "no_skip": PROPEXT,
    "canAdvance_iff": PROPEXT,
    "checkpoint_digest_mismatch": WITH_QUOTIENTS,
    "checkpoint_out_of_range": WITH_QUOTIENTS,
    "checkpoint_retry_allowed": PROPEXT,
    "progress_caught_up_iff": WITH_CHOICE,
    "progress_behind_iff": WITH_CHOICE,
    "progress_retry_required_iff": WITH_CHOICE,
    "progress_source_ledger_conflict": WITH_CHOICE,
    "progress_reader_ahead": WITH_CHOICE,
    "retention_mismatch": PROPEXT,
    "retention_zero_disabled": PROPEXT,
    "retention_synchronized": WITH_QUOTIENTS,
    "retention_positive_safe": WITH_QUOTIENTS,
    "rejected_preserves_cursor": PROPEXT,
    "alternate_recovers": PROPEXT,
    "crash_retry": WITH_CHOICE,
}


def check_module(module, namespace, theorems):
    subprocess.run(["lake", "env", "leanchecker", "-v", module], cwd=PROJECT, check=True)
    expected = {f"{namespace}.{name}": axioms for name, axioms in theorems.items()}
    # Inspect declarations in the compiled module. Structure and equation lemmas
    # occupy nested namespaces, outside the two public theorem inventories.
    program = f"""import {module}
open Lean
run_cmd do
  let env ← getEnv
  let some idx := env.getModuleIdx? `{module} | throwError "missing module {module}"
  let expected := [{", ".join("`" + name for name in expected)}]
  for info in env.header.moduleData[idx.toNat]!.constants do
    if info.type.hasSorry || (info.value? true).any (·.hasSorry) then
      throwError "sorryAx in {{info.name}}"
    if info.isTheorem && info.name.getPrefix == `{namespace} && !expected.contains info.name then
      throwError "unreviewed theorem {{info.name}}"
  for name in expected do
    unless (env.find? name).any (·.isTheorem) && env.getModuleIdxFor? name == some idx do
      throwError "missing theorem {{name}} in {module}"
"""
    program += "".join(f"#print axioms {name}\n" for name in expected)
    result = subprocess.run(
        ["lake", "env", "lean", "--stdin"], cwd=PROJECT, input=program,
        stdout=subprocess.PIPE, text=True, check=True,
    )
    # Lean wraps long axiom lists onto indented continuation lines.
    for line in re.sub(r"\n[ \t]+", " ", result.stdout).splitlines():
        match = re.fullmatch(r"'([^']+)' depends on axioms: \[([^\]]+)\]", line)
        if not match:
            raise SystemExit(f"Unexpected Lean output for {module}: {line}")
        name, dependencies = match.groups()
        allowed = expected.pop(name, None)
        if allowed is None:
            raise SystemExit(f"Duplicate or unexpected axiom report for {name}")
        actual = {item.strip() for item in dependencies.split(",")}
        if actual != allowed:
            raise SystemExit(f"{name} expected {sorted(allowed)}, found {sorted(actual)}")
    if expected:
        raise SystemExit(f"Missing axiom reports for {', '.join(expected)}")
    print(f"{module}: verified {len(theorems)} theorem names and exact axiom sets.", flush=True)


def main():
    subprocess.run(["lake", "build"], cwd=PROJECT, check=True)
    check_module("ProofOfEngagement", "ProofOfEngagement", REDEMPTION)
    check_module("PrivateStream", "ProofOfEngagement.Stream", STREAM)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        if error.stdout:
            print(error.stdout, file=sys.stderr, end="")
        sys.exit(error.returncode)
