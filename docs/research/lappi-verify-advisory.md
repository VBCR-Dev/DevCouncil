# Retroactive Baseline Study: `DEVCOUNCIL_LAPPI_ASK`

- **Study ID**: `lappi-verify-advisory`
- **Repository**: `DevCouncil`
- **Flag**: `DEVCOUNCIL_LAPPI_ASK` (retired legacy env var; companion `DEVCOUNCIL_LAPPI_COLLECT`)
- **Code references**: Removed `backend/go_orchestrator/devcouncil/verify/lappi.go` and `backend/go_orchestrator/devcouncil/lappi/asker.go`; shared client and PR triage APIs remain in `backend/go_orchestrator/devcouncil/lappi/`
- **Status**: `drop`
- **Owning loop**: `devcouncil-verify`

## Pre-stated hypothesis

Querying the local Lappi agent (`code.defect_class`) on redacted per-file diffs
after deterministic rigor gates (`DEVCOUNCIL_LAPPI_ASK=1`) will surface
high-signal advisory defect findings without altering blocking verify verdicts
or leaking withheld secret diff sections.

## Refuting result

This study would be refuted (triggering `drop`) if:

- calibrated advisory findings produce a false-positive rate that degrades
  developer trust during verification, or
- calibration entries remain unavailable across supported models so requests
  continue to refuse with `calibration_entry_missing` indefinitely.

The second refutation criterion was met: `code.defect_class` calibration entries
never landed across supported models, so live requests refused indefinitely with
`calibration_entry_missing` on the span slot and no labeled-diff evaluation
harness or precision/recall report was ever produced.

## Baseline comparison

Baseline deterministic verification (`DEVCOUNCIL_LAPPI_ASK` unset) runs rigor
gates with zero model calls. With `DEVCOUNCIL_LAPPI_ASK=1`, every request
refused with `calibration_entry_missing` on the span slot, so zero advisory gaps
were emitted and no committed precision/recall evaluation report exists.

## Decision

**Status: `drop` (refuted; verify hook and `DEVCOUNCIL_LAPPI_ASK` / `DEVCOUNCIL_LAPPI_COLLECT` plumbing removed).**

Every live `DEVCOUNCIL_LAPPI_ASK=1` request refused with
`calibration_entry_missing` on the span slot, and neither DevCouncil nor Manvi
has `code.defect_class` calibration entries or a labeled-diff evaluation
harness. Under the pre-stated refutation criterion, the study transitions to
terminal `drop`, and the dead verification hook (`verify/lappi.go`,
`Input.Lappi`, `runLappi`, `LappiAsker`, `lappi/asker.go`) is removed. Shared
`devcouncil/lappi` client, transport, caller-record, and PR triage APIs remain
intact for Manvi.

## Owning-loop handover spec

- **Owner**: `devcouncil-verify` maintainers.
- **Closure state**: Terminal `drop` recorded in `docs/research/ledger.json`;
  verify hook and verify-only `Asker` / `FromEnvironment` plumbing removed.
  Any future Lappi-backed verification experiment must open a new study gated
  behind `DEVMAP_EXP_*` with committed calibration data and a labeled-diff
  evaluation harness.
- **Guardrails**: Preserve deterministic verification verdicts, secret-diff
  withholding (`policy.WithholdSecretDiff`), `dcverify` gate behavior, and
  backward-compatible shared `devcouncil/lappi` client and PR triage APIs.
