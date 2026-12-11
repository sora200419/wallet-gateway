# Failures

Full record of each mishap in this project. The rule distilled from each one lives in `CLAUDE.md` ("Mishaps and Prevention Rules"), in the global ledger `~/.claude/CLAUDE.md`, or is automated; the "Rule destination" line says which.

### F-001 · 2026-12-10 · Mutation checks counted a compile error as a caught bug
- **Symptom**: The mutation script reported "caught" for two guards (R1 in the first pass, R2b) whose mutated runs showed `Tests: 0 total`; the referee found R2b in review round 3 (N5).
- **Root cause**: Not verified: the script counted any non-zero exit as a catch, and the mutations (`client && false`, renaming `onModuleInit`) broke compilation, so ts-jest ran no test at all.
- **Fix**: Mutations that compile (an early return instead of a rename); the script counts a mutation as caught only when the control run has no failing test and the mutated run has at least one `✕`.
- **Verification**: All 9 mutations rerun: every control passes, every mutated run shows "N failed" with N ≥ 1, every file restored with a matching hash.
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Regression and rejection tests must first prove they catch the bug"), rewritten to include it.
- **Recurrences**: none (a new failure mode of that global rule's family).

### F-002 · 2026-12-10 · The concurrent-replay test could not produce the race it was named after
- **Symptom**: Mutation A02 (nonce consumed with GET then DEL instead of one GETDEL) survived: "lets only one of five identical requests sent at once sign in" still passed.
- **Root cause**: Wrong assumption: five requests sent with `Promise.all` were assumed to overlap, but against local Redis each request finished GET and DEL in under a millisecond, before the next one reached its GET, so the test could not tell an atomic consume from a racy one.
- **Fix**: `delay(ms)` in `test/tcp-proxy.ts` holds Redis traffic 40 ms each way; the test sends the five requests through it, so all of them read before any deletes under GET-then-DEL.
- **Verification**: A02 run three times: control passes, mutated run fails (1 failed) each time; full `mutate.js A` 32 of 32 caught (review round 3).
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Stated delivery faults get a test harness that produces them"), rewritten to cover races between concurrent requests.
- **Recurrences**: none.

### F-003 · 2026-12-10 · A rejection test changed two fields, so one check hid the other
- **Symptom**: Mutation A03 (domain check removed) survived: the wrong-domain case also had a wrong URI host, so the URI check refused it anyway.
- **Root cause**: Not verified: the case was written as a realistic phishing message (domain and URI both changed) and assumed to test the domain check, without checking that only that check could refuse it.
- **Fix**: One field per case: a domain-only case and a URI-only case, each asserted with its audit reason.
- **Verification**: A03 and A04 each caught (1 failed when mutated, control passes, file restored with a matching hash).
- **Rule destination**: project `CLAUDE.md` ("Mishaps and Prevention Rules").
- **Recurrences**: none.

### F-004 · 2026-12-10 · README overclaimed audit coverage, and the first fix missed a copy
- **Symptom**: Review round 1 (R1): README said every sign-in attempt is audited, but 400, 429 and 503 write no row. After narrowing README and SECURITY.md, review round 2 found the same claim in the doc comment of `src/auth.ts`, and (R11) that a refusal whose audit write fails is answered 401 with no row, undocumented and untested.
- **Root cause**: Not verified: the claim was written from the design intent, not traced through each exit path of `verify`; the fix grepped the docs but not the source comments.
- **Fix**: README, SECURITY.md and the `src/auth.ts` comment list exactly what is and is not audited; test "a refused sign-in stays refused (401) when its audit write fails" and mutations A13b and A13c.
- **Verification**: `grep -rniE "every (sign-in|attempt)" src test docs README.md` has no hits; 57 tests pass; A13, A13b, A13c caught; review round 3 PASS.
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Trace claims to code and fix every copy of a changed fact"), source added.
- **Recurrences**: this is a recurrence of that global rule (PayPal F-009, F-014; oco-reactive F-006; Concordium Trusted Agents F-001; Midnight F-005). Automation proposed to the user, not built: a pre-commit check that greps README and docs for words such as "every", "all", "always" and "never" in changed lines and asks for the test that backs each.

### F-005 · 2026-12-10 · Module B mutation list left out guards that README described
- **Symptom**: Review round 1 (R1–R3): removing the leader check in `run()`, the `PX` / `PEXPIRE` in the lock script, or the `blockNumber` of the balance reads left every test green, while README said "only the holder follows the chain", "15 s expiry renewed every round" and "all read at one block".
- **Root cause**: The mutation list was written from memory of the guards, not built by walking each README claim and each conditional / script argument in `src/` and recording a test per item. The anvil "one leads" test looked like it covered the leader check, but publish-once hides a second scanning leader.
- **Fix**: Tests "an instance that does not hold the lock does not read the chain or publish", "the lock expires within 15 s, and every round of its holder resets that", "the snapshot reads ETH and token balances at one block"; mutations B34–B36, B45, B46.
- **Verification**: 104 tests pass; `mutate.js B` 44 of 44 caught and restored; review round 2 PASS.
- **Rule destination**: global ledger ("'Every X was checked' needs the list from the source", oco-reactive F-001), source to add after `harness-prune` (the ledger is at its 30-entry cap).
- **Recurrences**: recurrence of that global rule. Prevention for module C: before running mutate.js, list README "Tested:" sentences and every `if`/guard/Lua argument in the new files, one mutation or test name per line.

### F-006 · 2026-12-10 · A failed simulation clean-up was only logged, and its first fix broke on a lost reply
- **Symptom**: Review round 1 (R1): when the simulation node failed after `evm_snapshot` (the simulated approve already mined), the `evm_revert` in the error path failed and was only logged; nothing reverted later, so the shared anvil kept the half-run state and the user stayed impersonated, while SECURITY.md said "the snapshot is reverted when the node answers again". Round 2 (R7): the fix retried the revert, but when the first revert ran and only its reply was lost, anvil had already dropped the snapshot id and answered false, so every later simulation was refused until restart.
- **Root cause**: Wrong assumption, twice: that a clean-up step on external state either succeeds or can be forgotten, and that a call whose reply never came did not happen. The SECURITY sentence was written from the intended design, not traced to code or a test.
- **Fix**: `Simulator` keeps the snapshot as `dirty` until its clean-up succeeds and restores it before the next simulation (503 until then); the latest block hash is recorded before the snapshot, and a revert answered false counts as done only when the node is back at that block (else fail closed). Tests "the simulation node fails after the approve is mined…", "the reply to a revert is lost…", "a revert answered false while the node is not at the snapshot's block…" (`dropReplyTo` in `test/tcp-proxy.ts`); SECURITY.md reworded.
- **Verification**: 181 tests pass; mutations C91b, C91c, C91d caught and restored; review round 3 PASS; CI run 48574634590 green on e10b61e.
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Multi-step executors with side effects must finish on any error"), rewritten to cover failed clean-ups and retries after a lost reply; source added.
- **Recurrences**: the untested SECURITY sentence is another recurrence of "Trace claims to code and fix every copy of a changed fact" (see F-004); the automation proposed there is still not built.

### F-007 · 2026-12-11 · The web feed deduped transfer events on a different key than the gateway
- **Symptom**: Web demo review round 1 (R1, Blocking): `web/src/feed.ts` kept one state per transfer `id`, while the gateway keeps order per (`id`, `blockHash`) and keeps the id when a re-org moves a transfer; a re-org-moved transfer showed `removed` forever, and `feed.test.ts` asserted that wrong rule. Round 2 (R9): the first fix tracked only the entry's latest block, so a late event for the old block still rolled it back.
- **Root cause**: Missing information: the reducer was written from the event shape, not from the publisher's ordering contract (`src/ws.ts:28`, `src/watcher.ts:202-226`), and the tests encoded that assumption instead of the sequences the publisher can produce.
- **Fix**: `FeedEntry.blocks` keeps state per block hash with the same order rules; the shown block is the best one (confirmed > seen > removed). Tests: both settle orders, removed before seen, three late-event sequences, all blocks removed.
- **Verification**: `pnpm test` in `web/` 67 passed; guard removal caught all 5 feed guards by named tests; review round 3 PASS.
- **Rule destination**: project ledger `CLAUDE.md` ("A client of an event stream uses the publisher's key"); global ledger is at its 30-rule limit, promote at the next harness-prune.
- **Recurrences**: none.

### F-008 · 2026-12-11 · A multi-transaction send checked its preconditions only once
- **Symptom**: Web demo review round 2 (R10, Blocking): the swap page checked the quote's `validUntil` at the click only, then sent approve and swap in a loop; a slow approve let the swap go out after expiry, while README and SECURITY said signing stops at expiry. Round 3 (R13): the same for the wallet account (no `account` passed, so a switch mid-loop sent the swap from the new account).
- **Root cause**: Wrong assumption: that a check made when the user clicks still holds for every later step of a sequence that waits on the chain and the wallet between steps.
- **Fix**: `sendInOrder` in `web/src/swapView.ts` checks expiry and the connected account before each transaction; `sendTransactionAsync` gets `account: tx.from`. Fake-clock tests: approve mined past expiry → swap not sent; account switched after the approve → swap not sent. Docs scoped: a wallet prompt left open past expiry is not covered.
- **Verification**: 67 tests pass; guard removal caught the per-transaction expiry and account checks by named tests; browser swap with both transactions included.
- **Rule destination**: project ledger `CLAUDE.md` ("Re-check preconditions before every step of a sequence"); promote to global at the next harness-prune.
- **Recurrences**: none.

### F-009 · 2026-12-11 · A doc edit through Windows Python turned LF files into CRLF
- **Symptom**: Replacing strings in README.md, PLAN.md, docs/SECURITY.md and the interview notes with a `python - <<EOF` heredoc on Windows (`read_text` / `write_text`) rewrote every line ending as CRLF; `git diff --stat` showed 266 insertions for a few changed lines. Converted back with `sed -i 's/\r$//'` before anything was committed.
- **Root cause**: Did not follow an existing rule: the edit went through code in a shell heredoc instead of the Edit tool, and Windows text mode translates `\n` on write.
- **Fix**: Line endings restored and checked (`grep -c $'\r'` = 0); the next doc edit used a script file that reads and writes bytes, run from WSL.
- **Verification**: `git diff --stat` on the three repo docs back to the real changes; no CR in any of the four files.
- **Rule destination**: recurrence of the global rule "No file content through the shell"; source added. Automation (a guard-hook rule on heredoc scripts that write files) proposed to the user, not built.
- **Recurrences**: of that global rule; earlier sources PayPal F-001, oco-reactive F-004, Midnight F-003, Midnight F-004.

### F-010 · 2026-12-11 · A bundle check was said to cover code the bundle did not contain
- **Symptom**: Review round 2 of the `mobile/` scaffold (R9): `docs/ROADMAP.md` said mnemonic generation was checked "in the JS bundle", and the user was told the Android export bundled viem. A sourcemap search of the export found no viem, @scure or @noble module.
- **Root cause**: Not verified: Metro bundles only what the entry imports, and `App.tsx` imports neither viem nor @scure; the claim was written from what was installed, not from what the check loaded.
- **Fix**: ROADMAP, PLAN and `mobile/AGENTS.md` say the bundle check covers only the entry, the polyfill and quick-crypto, and that bundling viem/@scure/@noble under Metro/Hermes and native randomness are unverified (phase 1's first gate).
- **Verification**: `grep -rni bundle` over CLAUDE.md, README.md, PLAN.md, docs, `mobile/AGENTS.md` and `mobile/src`: no remaining coverage claim; review round 3 PASS.
- **Rule destination**: global ledger `~/.claude/CLAUDE.md` ("Trace claims to code and fix every copy of a changed fact"), rewritten to name build and bundle checks; source added.
- **Recurrences**: of that global rule (also wallet-gateway F-004). No automation: whether a check loaded a module depends on the tool (sourcemap, coverage report), so it stays a referee check, claim by claim.
