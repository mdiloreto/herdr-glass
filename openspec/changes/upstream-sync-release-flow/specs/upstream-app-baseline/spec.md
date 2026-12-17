# Spec Delta

## Purpose

Defines how the pack pins a supported Herdr App release, derives a normalized baseline of Herdr's shipped `main` layout and mods, and detects, classifies, and resolves upstream improvements so `glass-insights` inherits them by default.

## ADDED Requirements

### Requirement: Pinned Herdr App baseline release
The repository MUST record the supported Herdr App release explicitly in a versioned manifest with a release tag and an immutable full commit SHA. Install-time and runtime code MUST NOT query or follow a newer upstream release automatically; only an explicit developer update command changes the pin.

#### Scenario: Explicit baseline pin
- **WHEN** a maintainer opens the baseline manifest
- **THEN** it contains the Herdr App release tag and full commit SHA that the pack targets

#### Scenario: Installer stays pinned offline
- **WHEN** `scripts/install.mjs` runs in check or apply mode with no network access
- **THEN** it uses only the local checkout and does not resolve or fetch a newer Herdr App release

### Requirement: Normalized shipped-main baseline
The workflow SHALL derive a normalized baseline from the pinned Herdr App commit covering shipped layout schema fields, layout `options` declarations and defaults, `preview` configuration, the shipped mods inventory with content hashes, default keybindings, and shipped feature references needed to explain behavior changes.

#### Scenario: Baseline captures layout options and schema
- **WHEN** the baseline is generated from the pinned Herdr App tree
- **THEN** it records every shipped `main` option name and default, layout root and node schema fields including `preview`, rounded frames, pane `veil`, `focus_lone`, and `program_background`

#### Scenario: Baseline captures shipped mods and keys
- **WHEN** the baseline is generated
- **THEN** it lists each shipped mod with a stable identifier and content hash and records default keys from the shipped key files

### Requirement: Upstream release comparison with stable item IDs
The workflow MUST compare the previously pinned Herdr App release against a candidate release and compare the candidate baseline against the pack. Every finding MUST have a stable item ID and exactly one classification: adopted, deliberately-different with evidence and rationale, missing, or pending-review.

#### Scenario: Candidate release adds an option and a key
- **WHEN** upstream adds a new `main` option and default keybinding between the old pin and the candidate
- **THEN** the report lists each as a separate stable item with its upstream reference and classification

#### Scenario: Stable IDs across runs
- **WHEN** the comparison runs twice with unchanged inputs
- **THEN** item IDs and ordering are identical between runs

#### Scenario: Bookkeeping-only change keeps prior disposition
- **WHEN** a previously classified deliberately-different item is unchanged except its tracked evidence path moved
- **THEN** the existing disposition is preserved or explicitly re-reviewed rather than silently reclassified as missing

### Requirement: Replacing a shipped mod never hides upstream changes
When the pack replaces a shipped mod with a local fork or another mod, upstream changes to the replaced shipped mod MUST still be analyzed and each change MUST be either ported into our mod or explicitly declined with evidence and rationale.

#### Scenario: Upstream fixes a replaced mod
- **WHEN** a candidate Herdr App release changes a shipped mod that the pack replaces, such as a sidebar, tabs, files, changes, or spaces mod
- **THEN** the report surfaces the upstream change as an item linked to our replacement mod and does not suppress it because of the replacement

#### Scenario: Declining an upstream mod change
- **WHEN** a maintainer records a deliberately-different disposition for a replaced-mod change
- **THEN** the item requires evidence and rationale identifying the upstream files or commit and why our replacement intentionally differs

### Requirement: Unresolved baseline gaps block release
Items classified as missing or pending-review MUST prevent a clean release check until they are adopted or recorded as deliberately-different with evidence. The release gate MUST report the count and identifiers of blocking items.

#### Scenario: Missing option blocks release
- **WHEN** a candidate or pinned baseline item is classified as missing
- **THEN** the release check exits as incomplete and lists that item ID and its acceptance criteria

#### Scenario: Reviewed deferral clears the gate
- **WHEN** every missing or pending-review item has an explicit reviewed disposition with evidence
- **THEN** the baseline dimension passes for release

### Requirement: Glass layout inherits shipped main by default
The `glass-insights` target model MUST inherit every shipped `main` layout option and schema improvement by default, with custom glass look and mod replacements represented as explicit overrides. Shipped options MUST be functionally supported by the pack's layout or mods, not only copied into JSON.

#### Scenario: Adopting an option with behavior
- **WHEN** a shipped `main` option such as `pane_gaps`, `sidebar_button`, `space_marks`, or `helpers` is adopted
- **THEN** `glass-insights` declares it and the relevant pack mod reads and applies its value or the item remains explicitly tracked until the behavior is implemented

#### Scenario: Shipped option definitions are not blindly copied
- **WHEN** a shipped `main` option declares a `set` patch targeting a Herdr node ID such as `sheet`, `main`, or `panel` that does not exist verbatim in `glass-insights`
- **THEN** adoption preserves option metadata (`kind`, `label`, `description`, `default`, `choices`) and either rewrites the patch to valid glass node IDs where semantically valid or implements the behavior in pack mods via `layoutOptions()`/props, and an option whose behavior is not functional is not classified as adopted

#### Scenario: Custom replacement is explicit
- **WHEN** the pack intentionally replaces a shipped mod such as `sheet-tabs` with `better-tabs`
- **THEN** the baseline report records that override and the upstream features it must preserve

#### Scenario: Default key adoption is add-only
- **WHEN** a safe deterministic update adopts new recommended default keys into `keys.fragment.json`
- **THEN** existing pack bindings are not silently overwritten and the change is reported

### Requirement: Deterministic reports and AI work order
The baseline workflow SHALL emit human-readable Markdown, stable machine-readable JSON, and an AI work order. Each work-order item MUST include its stable ID, affected pack files, upstream references, evidence, suggested action, and acceptance checks.

#### Scenario: Work order item for a new upstream feature
- **WHEN** the report includes a pending item for a new upstream pane header branch label
- **THEN** the work order identifies the relevant pack mod files, upstream commit reference, evidence, suggested port action, and checks that prove the feature works

#### Scenario: Check mode is read-only and offline-capable
- **WHEN** check mode runs with a cached baseline and no network access
- **THEN** it writes nothing into tracked files and produces the same report format from the cache

#### Scenario: Missing cache fails clearly
- **WHEN** check mode needs a baseline that is neither cached nor available from the pinned commit offline
- **THEN** it exits with a runtime error that names the missing baseline and how to populate it

### Requirement: Safe deterministic apply only
The baseline command MAY apply deterministic bookkeeping changes such as adding default keys add-only or updating disposition files when explicitly invoked. Semantic porting work MUST be performed by a human or AI following the work order, with verification recorded.

#### Scenario: Apply runs without semantic edits
- **WHEN** a maintainer runs the baseline apply command
- **THEN** it applies only deterministic updates such as bookkeeping or add-only key adoption and leaves semantic layout and mod porting for the work order

#### Scenario: AI marks completion with evidence
- **WHEN** an AI completes a work-order item
- **THEN** it records the files changed, commands run, acceptance checks passed, and resulting disposition
