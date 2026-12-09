# Failures

Full record of each mishap in this project. The rule distilled from each one lives in `CLAUDE.md` ("Mishaps and Prevention Rules"), in the global ledger `~/.claude/CLAUDE.md`, or is automated; the "Rule destination" line says which.

### F-001 · 2026-12-10 · Mutation checks counted a compile error as a caught bug
- **Symptom**: The mutation script reported "caught" for two guards (R1 in the first pass, R2b) whose mutated runs showed `Tests: 0 total`; the referee found R2b in review round 3 (N5).
- **Root cause**: Not verified: the script counted any non-zero exit as a catch, and the mutations (`client && false`, renaming `onModuleInit`) broke compilation, so ts-jest ran no test at all.
- **Fix**: Mutations that compile (an early return instead of a rename); the script counts a mutation as caught only when the control run has no failing test and the mutated run has at least one `✕`.
- **Verification**: All 9 mutations rerun: every control passes, every mutated run shows "N failed" with N ≥ 1, every file restored with a matching hash.
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Regression and rejection tests must first prove they catch the bug"), rewritten to include it.
- **Recurrences**: none (a new failure mode of that global rule's family).
