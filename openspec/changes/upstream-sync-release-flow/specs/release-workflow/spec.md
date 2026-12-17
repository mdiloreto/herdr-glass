# Spec Delta

## Purpose

Defines the unified release checklist, check/plan/report outputs, honest handling of unavailable live verification and waivers, release preparation without publishing, the shared AI-executable workflow, and deterministic exit codes.

## ADDED Requirements

### Requirement: Unified release check
The release workflow SHALL combine checks for Herdr App baseline gaps, third-party dependency pins and deferrals, fork upstream sync states, required version bumps, provenance and license outputs, documentation and release notes, static tests, and live `herdr-app check` results into one report with per-item status and verification.

#### Scenario: All dimensions evaluated
- **WHEN** a release check runs
- **THEN** the report contains sections or items for baseline, dependencies, forks, versions, provenance/licenses, docs/notes, static tests, and live app checks, each with status and evidence

#### Scenario: Layout and mod versions checked
- **WHEN** the layout or a versioned mod such as `preview-plus` changed since the last release
- **THEN** the release check requires the version bump defined by repository conventions and flags it if missing

#### Scenario: Static tests run
- **WHEN** the release check runs static verification
- **THEN** it runs the repository test suite including the new workflow tests and records the command and result

### Requirement: Live check honesty and explicit waivers
When `herdr-app` is unavailable or a live check cannot run, the workflow MUST record that item as unverified or blocked rather than passed. A release MAY proceed with such an item only through an explicit waiver that names the item, rationale, and evidence or environment constraint.

#### Scenario: App unavailable
- **WHEN** `herdr-app check` cannot run because the binary is absent
- **THEN** affected items are reported as unverified or blocked and the check does not silently pass

#### Scenario: Waiver recorded
- **WHEN** a maintainer waives an unverified item
- **THEN** the waiver records the item ID, rationale, and who or what accepted it, and the report shows it as waived rather than passed

#### Scenario: Unwaived blocked item fails gate
- **WHEN** an item is blocked or unverified with no waiver
- **THEN** the release check does not report a clean release

### Requirement: Release preparation without publishing
The release workflow SHALL optionally prepare release changes, such as creating a release branch or commit set, generating a PR body, or writing the release report, but MUST NOT push, tag, create a PR, or merge automatically. Prepared changes MUST follow the repository's git and account routing rules.

#### Scenario: Prepare writes local release artifacts only
- **WHEN** a maintainer runs release preparation
- **THEN** it produces the local branch or commits and report or PR body without pushing, tagging, or merging

#### Scenario: No remote mutations
- **WHEN** any release command runs in check or prepare mode
- **THEN** it performs no remote write operations

### Requirement: Shared machine-readable results for scripts and AI
Every sync and release check SHALL emit a stable machine-readable result and a human-readable report from the same underlying data. Each checklist or work item MUST include a stable identifier, status, affected files or systems, verification command or acceptance check, and suggested action where work remains.

#### Scenario: Script and AI consume same plan
- **WHEN** a script parses the JSON result and an AI reads the generated work order from the same run
- **THEN** both see the same item IDs, statuses, affected files, and acceptance checks

#### Scenario: AI completion requires verification evidence
- **WHEN** an AI resolves a work item
- **THEN** the workflow requires recorded evidence that the item's verification or acceptance check ran and passed before the item can be marked done

### Requirement: Repository AI workflow documentation
The repository MUST document the scripted check, apply, update, sync, and release commands and the AI execution loop in repository documentation and agent instructions so a human or AI can run the same workflow from one documented source of truth.

#### Scenario: Documented workflow matches commands
- **WHEN** a maintainer or AI reads the repository workflow documentation
- **THEN** it shows the supported commands, modes, output formats, exit codes, and how to work the generated plan without marking checks done without evidence

### Requirement: Release report audit trail
The release report MUST record the pinned Herdr App baseline target, baseline item dispositions, dependency updates and deferrals, fork sync states and deferrals, changed versions, commands run, and results sufficient to audit why the release passed or failed.

#### Scenario: Report explains dispositions
- **WHEN** a release report is generated
- **THEN** it lists the baseline target and each non-default disposition with its evidence, each update or deferral with commit references, fork states, and version changes

#### Scenario: Report records commands and results
- **WHEN** verification commands run during the release check
- **THEN** the report records each command and its result so a reviewer can reproduce the check

### Requirement: Deterministic exit codes
Sync and release commands MUST use deterministic exit codes: 0 when the requested operation is clean and complete, 1 when pending items, gaps, failures, or unwaived checks require action, and 2 for usage errors or runtime errors such as missing inputs or unreachable required tools.

#### Scenario: Clean check exits zero
- **WHEN** a release check finds no gaps, pending items, failures, or unwaived checks
- **THEN** the command exits with status 0

#### Scenario: Pending work exits one
- **WHEN** a check reports missing baseline items, stale pins, pending fork syncs, test failures, or unwaived unverified items
- **THEN** the command exits with status 1

#### Scenario: Usage or runtime error exits two
- **WHEN** a command receives invalid options or cannot perform a required local operation such as reading a manifest
- **THEN** it exits with status 2 and reports the error clearly
