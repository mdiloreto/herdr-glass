# Spec Delta

## Purpose

Defines how locally forked mods are inventoried with their upstream source and base commit, how upstream changes are discovered and integrated without rewriting history, and how conflicts, verification, version bumps, and deferrals are recorded.

## ADDED Requirements

### Requirement: Machine-readable fork inventory
Every forked mod MUST be recorded in a machine-readable manifest with its local mod path, upstream repository and source path, base commit, license, local rationale or notes, and any shared upstream base between multiple forks. `PROVENANCE.md` fork information MUST be generated or validated from this manifest.

#### Scenario: Shared-base forks remain separate entries
- **WHEN** two local mods such as `better-sidebar-rail` and `rail-next` share the same upstream repository, path, and base commit
- **THEN** each has its own entry with its own local path and notes and both resolve to the same upstream source

#### Scenario: Fork manifest and provenance drift
- **WHEN** a fork entry is missing from the generated provenance table or disagrees with it
- **THEN** validation fails and identifies the divergent fork and field

### Requirement: Upstream discovery since recorded base
The fork workflow SHALL discover upstream commits since each fork's recorded base commit that touch the fork's upstream path, including commits that moved or restructured that path, and report upstream head, candidate commits, local divergence, and changed files.

#### Scenario: Upstream commits touch fork path
- **WHEN** the upstream path of a fork has new commits after its recorded base
- **THEN** the report lists each candidate commit and references the affected upstream files and local mod

#### Scenario: Upstream moves the fork path
- **WHEN** upstream relocates or renames a fork's upstream path in a newer commit
- **THEN** the discovery report notes the move and points to the new path instead of reporting the fork as deleted

#### Scenario: Fork up to date
- **WHEN** no upstream commits after the base touch the fork path
- **THEN** the fork is reported as up to date with its recorded base

### Requirement: Non-rewriting integration preserving local changes
Integrating upstream into a fork MUST add commits on the pack's history without force-pushing, rebasing shared history, or rewriting published commits. Local fork modifications MUST be preserved across integration, using three-way or patch application over the recorded base, and the recorded base commit MUST be updated only after full integration and verification succeed.

#### Scenario: Clean upstream integration
- **WHEN** upstream changes do not overlap local fork edits
- **THEN** integration applies the upstream changes and records a new commit while preserving all local fork behavior

#### Scenario: Base update after verification
- **WHEN** integration and all required verification pass
- **THEN** the fork manifest is updated to the integrated upstream commit in the same change set

#### Scenario: Failure leaves recorded base intact
- **WHEN** integration fails or is unfinished
- **THEN** the recorded base commit remains unchanged and no partial state is recorded as integrated

### Requirement: Resumable conflict surfacing
When upstream changes conflict with local fork edits, the workflow MUST stop cleanly without leaving the working tree in an unrecoverable or ambiguous state and MUST report conflict identifiers, affected files, and upstream and local commits so a human or AI can resolve them and resume.

#### Scenario: Conflict reported for resolution
- **WHEN** a three-way application conflicts in a fork file
- **THEN** the report identifies the fork, files, upstream commit, local commit or evidence, and a resumable state for continuing after resolution

#### Scenario: Resume after conflict resolution
- **WHEN** a human or AI resolves the reported conflict and resumes the sync
- **THEN** the workflow verifies the resolution and completes base and metadata updates without restarting unrelated forks

#### Scenario: Working tree guard
- **WHEN** the pack repository has unrelated uncommitted changes that would make conflict resolution ambiguous
- **THEN** the integration command refuses to start and explains the required clean state

### Requirement: Fork verification and version bumps
A fork changed by an upstream sync or by local porting MUST pass its mod-specific tests and `herdr-app check` when the app is available before its new state is declared complete, and MUST bump its mod version when the repository convention requires it.

#### Scenario: Changed fork passes checks and bumps version
- **WHEN** a fork with a `mod.json` version such as `preview-plus` changes during sync
- **THEN** verification runs its tests and `herdr-app check`, and its version is bumped according to the documented convention

#### Scenario: Check tool unavailable
- **WHEN** `herdr-app` is not available in the environment
- **THEN** `herdr-app check` is reported as unverified or blocked rather than passed, and the release workflow requires an explicit decision or waiver

### Requirement: Explicit fork sync deferrals
A fork's upstream sync MAY be deferred by recording the reviewed upstream commit, rationale, and date or evidence. The release check MUST treat a recorded deferral as deliberate and an unreviewed upstream advance as pending.

#### Scenario: Deferred upstream commit
- **WHEN** a maintainer reviews upstream commits for a fork and defers syncing them
- **THEN** the fork state records the reviewed upstream commit and rationale and the release report shows the deferral

#### Scenario: Forgotten upstream advance
- **WHEN** upstream advances beyond a fork's base without integration or a recorded deferral
- **THEN** the release check reports the fork as pending sync
