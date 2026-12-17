# Spec Delta

## Purpose

Defines machine-readable provenance for vendored mods, helpers, and pack sources, and provides safe discovery, validation, and explicit updating of third-party pins with legal output consistency and auditable deferrals.

## ADDED Requirements

### Requirement: Machine-readable provenance for all external sources
Every vendored mod, helper source build, and forked mod MUST be recorded in machine-readable manifests with its upstream repository, source path, immutable commit, license identifier, and local pack destination. Original mods MUST be distinguishable from vendored and forked content. Existing `vendor.json` and `requirements.json` pins MUST be reused or imported without creating conflicting duplicate pins for the same destination.

#### Scenario: Complete inventory reported
- **WHEN** provenance validation runs against the pack
- **THEN** every mod under `mods/` is classified as original, vendored, or forked, and every helper source pin is accounted for exactly once

#### Scenario: Conflicting duplicate pins detected
- **WHEN** a destination is pinned to different commits in two manifests
- **THEN** validation fails and names both pins and the conflicting destination

### Requirement: Generated and validated legal outputs
`PROVENANCE.md`, `NOTICE`, and `LICENSES/` content MUST be generated or validated from the machine-readable provenance, including upstream license and notice files, and validation failures MUST fail the update or release check. Hand-written prose notes MAY be preserved as supplemental fields but MUST NOT be the only record of a pin.

#### Scenario: Legal output matches manifest
- **WHEN** a new pinned commit changes upstream license or notice text and an update is applied
- **THEN** the corresponding `LICENSES/` files are refreshed and `PROVENANCE.md` reflects the new commit before the pin is accepted

#### Scenario: Missing license fails validation
- **WHEN** a vendored source lacks a discoverable license file at its pinned commit
- **THEN** validation fails with the repository, commit, and missing license detail

### Requirement: Dependency update discovery
The dependency workflow SHALL discover the latest candidate commit and release metadata for every vendored source and helper source pin, and report the current pin, latest candidate, and a concise change summary including whether the tracked paths changed.

#### Scenario: Newer commit available
- **WHEN** a vendored repository has a newer default-branch commit than the pinned commit
- **THEN** the report lists the mod, current pin, candidate pin, and changed paths under the tracked source path

#### Scenario: Offline or unreachable source
- **WHEN** discovery cannot reach an upstream repository or has no network access
- **THEN** it reports an explicit offline or unreachable status for that source without crashing discovery for other sources or modifying files

#### Scenario: Up to date source
- **WHEN** the pinned commit is the latest candidate for tracked paths
- **THEN** the source is reported as up to date with no update item

### Requirement: Safe explicit update application
Only an explicit update command MAY change pins and copy vendored content. The command MUST apply the same source safety checks as `scripts/vendor.mjs`, including rejecting symlinks, path escapes, and `.git` paths; refresh license and notice files; update a source's pin only after its copy succeeds; leave other sources intact or roll back on per-source failure; and MUST NOT commit or push.

#### Scenario: Update writes content and pin together
- **WHEN** a maintainer updates a vendored mod to a validated candidate commit
- **THEN** the destination files, legal outputs, and manifest pin are updated consistently for that source

#### Scenario: Unsafe upstream content refused
- **WHEN** a candidate commit contains a symlink or path escaping the tracked source directory
- **THEN** the update is refused, the existing pack files and pin remain unchanged, and the failure is reported for that source

#### Scenario: Fetch failure leaves pack unchanged
- **WHEN** fetching a candidate commit fails or the commit is missing
- **THEN** the source's files and pin are left at their previous state and the command reports the failure and exits non-zero where documented

#### Scenario: Scripts never commit or push
- **WHEN** an update command completes successfully
- **THEN** it has not created commits, pushed, or rewritten history in the pack repository

### Requirement: Refuse to overwrite locally edited vendored content
Before replacing a vendored destination, the update command MUST detect local divergence from the recorded vendored content and refuse to overwrite it, suggesting conversion of the mod to a recorded fork.

#### Scenario: Local edit detected
- **WHEN** a file under a vendored mod destination differs from the content recorded for its current pin
- **THEN** the update is refused for that mod and the report suggests creating a fork entry instead of overwriting

#### Scenario: Unmodified destination updated
- **WHEN** the destination matches its recorded vendored content and passes checks
- **THEN** the update may replace it with the candidate content

### Requirement: Explicit deferrals distinguish deliberate holds
A source update MAY be deferred only by recording the reviewed candidate commit, rationale, and reviewer or evidence. The release gate MUST distinguish an explicit deferral from a forgotten stale pin.

#### Scenario: Deferral recorded
- **WHEN** a maintainer defers updating a source after reviewing a candidate commit
- **THEN** the state records the deferred candidate commit and rationale, and the release check reports it as a deliberate deferral rather than a failure

#### Scenario: Unreviewed stale pin blocks
- **WHEN** a source has a newer candidate commit with neither an update nor an explicit deferral
- **THEN** the release dependency check reports the stale pin as pending
