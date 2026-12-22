# Spec: Self-Correcting Tab Names and Pane Names in Go To

- **Status:** Proposed
- **Owner:** `mdiloreto/herdr-agent-names` (naming) and `mdiloreto/herdr-glass` (Go To)
- **Related code:** `mods/agent-names` (vendored, changed upstream), `mods/goto`, `mods/better-changes/views/pane-header.js`

---

## 1. TL;DR

`agent-names` names a tab once per set of evidence and never looks at the result again, so a wrong name is permanent. Go To does not index the title a pane's header shows.

- The mod checks every name, new or already set, against what the tab's panes say. A name that fails gets a bounded correction: the namer is told which name was rejected and why.
- On the first run after the update, every tab the mod named is evaluated once more. Good names are offered as the current name.
- Go To indexes each pane's header title, for the pane and for its tab, and shows it in the row.

## 2. Confirmed Statement of Intent

- **Outcome:** tab names that fix themselves, with nobody renaming by hand; Prefix+Space finds a pane by the name on its header.
- **Out of scope:** overriding a name a person typed because of a check; choosing one language for all names; space names; Go To's ranking formula.

## 3. Current Behavior and Causes

| Cause | Effect |
|---|---|
| `shouldSkipNaming` returns true while the fingerprint is the same, whatever the name | A bad reply stays forever |
| Nothing compares a reply with the evidence | A PR or ticket taken from a passing step or screen, or from another lane, becomes the name |
| A fingerprint from an older version is adopted without naming again | Names given by older rules were never evaluated again |
| Names set by tools (a role glyph, a lane slug) can be stored as typed by a person | They steer the namer, and `humanOwned` turns the role and anchor checks off |
| The fallback name is recorded like a namer's | A tab named while every namer was down keeps the fallback |
| Tabs are named without knowing the others | Two tabs get almost the same name |

## 4. Proposed Solution: Naming

```
evidence changed --+
name fails check --+--> queue --> namer --> format --> check --ok-----> rename
fallback in use  --+                                     |
                                                       fails --> keep the name, count one fix,
                                                                 queue again with the reason (max 2)
```

### 4.1 The check

A new pure module, `check.js`, returns the problems of a name after `formatTabName`. An empty name is a failure too.

| Problem | Rule |
|---|---|
| `anchor` | The name holds a PR or ticket that is not in the durable evidence |
| `missing-anchor` | A pane's lane note has PRs or tickets and the name has none of them. A ticket counts here only if its prefix is upper case or its number has 3 digits or more, so "phase-2 cleanup" asks for nothing |
| `slug` | Without its glyph and ignoring case, a word of the name is `lane-*`, `resume-*` or `l<number>-*`, or has three or more parts joined by `-` or `_` and equals a pane's lane name, folder name or last branch segment. `CVE-*` and `GHSA-*` are exempt |
| `duplicate` | Another tab of the same space has the same words, ignoring case, glyph and accents |

**Durable evidence** is each pane's session, title, lane name, lane note, parent lane, branch and folder, the space's name, and the typed name while it is the tab's current name. A step, a lane state and a screen excerpt are not: they pass while the task stays.

**Anchors:** all of them are read, not the first. `PR 29`, `PR-29`, `PR #29`, `PR#29` and `#29` are the same anchor. Words that only look like tickets (`UTF-8`, `SHA-256`, `GPT-5`, `HTTP-2`, `ISO-8601`, `RFC-9110`, `NODE-22`, `AES-256`, `RSA-2048`, `HMAC-512`) are not anchors. A whole CVE or GHSA id is one anchor. A ticket in the name also matches evidence that writes it with a space or `_` (`phase 2` for `PHASE-2`).

**Duplicates:** a name a person typed always stays. Between two names of the mod, the first tab in the space stays.

### 4.2 Correction and its limits

- One retry mechanism: the queue. There is no second call inside a job.
- `agent-names.named[tab]` gains `by` (who named it), `fixes` (corrections spent on this fingerprint) and `rejected` (a reply that failed the check).
- A correction is due when the reply was rejected or the tab's name fails the check. At most **2** per fingerprint, so 3 calls in all; the second waits for the rename window. A new fingerprint resets the count, but a wrong name whose evidence just changed waits for the rename window too, so a title that keeps changing cannot buy a call each time.
- The prompt leaves the failing name out of `Current name` and carries `Rejected name: <name> (<reason>)`, one line for the tab's own wrong name and one for the last rejected reply. For a duplicate it also carries `Other tabs: ...`, the names in that space. Neither line is part of the fingerprint.
- When the corrections are spent and the last reply fails too, a tab with no name, with only its program's name, or with a wrong name of the mod gets the rule-made name if that one passes the check. A good current name stays, and so does a name that changed since the last render.
- When every namer was down, the record says `by: "rule"`, also when the name was kept. Such a tab is tried again once an hour. That does not spend `fixes`.
- The rule-made name is applied only when it passes the check. One exception: a tab with no name of its own (none, or only its program's) takes it even when another tab in the space already has that name.
- A tab is not queued while its job runs, or for one minute after a rename that has not landed. The running job is kept in memory and `named` is written when it ends, so a job cut by a reload runs again.
- `shared()` can return an old value after a write. The last record and a name typed live stay in memory until the shared state shows them.
- When a retry is waiting for a time, the poll timer asks for a render once it is due.

### 4.3 Names a person typed

- `humanOwned` means the tab's current name is the typed one. Once the mod renames the tab, the checks apply again. The typed name stays as a hint.
- A human-owned name is never corrected by a check, and an update of the fingerprint version does not evaluate it.
- A rename seen live is a person's, except exactly `lane-<lane name>`. A name first seen at start with a role glyph or equal to a pane's lane name is a tool's.
- `typedName` itself refuses a tool's name, or each render would find it again and cancel the running job. Stored typed names of that kind are dropped once, while the record still has an older fingerprint version.

### 4.4 One evaluation after the update

The fingerprint version goes from `v2` to `v3`. Older fingerprints are adopted without a call only for human-owned names. Every other tab is evaluated once, one call at a time, with its name as `Current name` when it passes the check.

### 4.5 The prompt

- `buildPrompt` no longer sends a pane's status or lane state. They are not in the fingerprint, and they are where names such as "Fix Pushed" come from.
- The namer is told to keep a current name only when it says what the sessions work on; never to name a state; never to take a PR or ticket from a step or a screen; and never to answer with the rejected name.

## 5. Proposed Solution: Go To

- The name Go To gives a pane is first the title its header shows (`shared("pane-heads")[pane].title`), then what it is today. Both the index and the stored earlier names use it. There is no new field, weight or row rule: `session`, `label`, `member` and the row already handle it.
- In a named tab, an agent's own live title goes before the tab's name.
- A mod pane goes by its header's file name and its own title (`main.js · Files`), so both find it. File names are not stored as earlier names.

## 6. Technical Decisions

1. **Check in code, name in the model.** Rules are testable and free; a second model as judge would double the calls and could disagree forever.
2. **Reject instead of cleaning the text.** Removing a wrong PR from a name can leave a wrong topic; the namer sees the reason and the evidence.
3. **Keep the name when nothing better passes.** A flawed name still helps more than one that keeps moving.
4. **No list of state words.** It would miss other languages and reject valid names. The states are no longer sent instead.
5. **Header title as the pane's name in Go To.** A separate field would repeat text in the row and add "Claude" to every tab.

## 7. Verification

- Unit tests per rule, with synthetic names, including names that must pass.
- Tests on the real `main.js` with a fake host: correction, limit of calls, no second job while one runs, typed name untouched, tool name without a cancel loop, duplicate pair, fallback retry beyond the limit, one evaluation after the update, a due retry with no render.
- Go To: a pane and its tab found by a header title no other field has; no repeated field.
- After release: wrong names corrected by the mod; a 12 minute sample with no tab renamed again and again; panes found by header.

## 8. Execution Map

1. `herdr-agent-names`: check, correction, prompt, tests. PR and merge.
2. `herdr-glass`: Go To and this spec, plus the vendor pin to that merge.
3. Release, install, live verification.

## 9. Open Questions

None that block the work. The limit of 2 corrections and the one hour for the fallback are proposed values, to adjust with the live sample.

## 10. Decision Log

| Date | Decision | Evidence |
|---|---|---|
| 2026-12-22 | The mod corrects wrong names; nobody renames by hand | User's request |
| 2026-12-22 | Go To indexes the pane header title | User's request; 13 of 70 live headers were not in the stored Go To name |
| 2026-12-22 | One retry mechanism, a job kept in memory while it runs, and `typedName` refusing tool names | Gemini 4 Neon spec review, findings 1, 2, 6, 7 |
| 2026-12-22 | Typed names keep their adoption and win duplicate pairs; duplicates only within a space | Same review, findings 4, 5, 8, 12 |
| 2026-12-22 | No `status` rule; status and lane state leave the prompt | Same review, finding 10 |
| 2026-12-22 | Changed evidence waits for the window; records stay in memory until the shared state shows them; short lower-case tickets are not demanded | Code review of the naming change, reproduced against `main.js` |
| 2026-12-22 | Header title enters Go To through the pane's name, not a new field | Same review, finding 3 |
