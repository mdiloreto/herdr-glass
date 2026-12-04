# herdr-org

`herdr-org` is a small command-line tool that keeps Herdr App space folders in line with a
declarative spec file. You describe your folders once; the tool compares that description with the
live window and the folders file, prints a Terraform-style list of actions, and applies the safe ones.

It ships in the pack as `scripts/herdr-org.mjs` with a `bin/herdr-org` wrapper.

## What it does

- Creates folders declared in the spec but missing from the folders file.
- Updates declared fields (color, match, path) on existing folders.
- Removes stale `of` entries pointing at closed or remote spaces.
- Renames spaces whose names use a prefix with different casing.
- Files unfiled prefixed spaces into their folder.
- Flags, but does not apply by default, moves between folders and prefix renames.
- Notes spaces that look unfiled.
- A space kept out of folders is never filed back automatically; refiling it needs `--only refile:<id>`.

Spaces on other machines are ignored. The tool never reorders folders.

## Spec format

A JSON file:

```json
{
  "folders": [
    { "name": "Work", "prefix": "Work:", "color": "#e9b44c", "match": "~/code/work", "path": "~/code/work" },
    { "name": "Side", "prefix": "Side:" },
    { "name": "Archive" }
  ]
}
```

- `folders` is required.
- Each folder needs `name`; names must be unique case-insensitively.
- `prefix`, `color`, `match`, `path` are optional strings.
- Unknown keys are an error.
- Two prefixes where one is a case-insensitive prefix of the other are an error.

A spec folder adopts the folder in the file whose name matches case-insensitively, keeping its id.

## Commands

```
herdr-org plan   [--spec <file>] [--json]
herdr-org apply  [--spec <file>] [--only <action-id>]... [--json]
herdr-org ensure --name <space name> [--folder <folder name>] [--cwd <dir>] [--spec <file>] [--json]
```

Spec path: `--spec`, else `$HERDR_ORG_SPEC`, else `~/.config/herdr-org/spec.json`.
Folders file: `$HERDR_SPACE_FOLDERS`, else `~/.config/herdr-space-folders.json`. A missing folders
file counts as empty.

### plan

Prints the actions needed. Exit code 0 when there is nothing to do, 2 when there are actions.

### apply

Applies every safe action by default. With `--only`, applies exactly the listed action ids (any level
except notes) and nothing else. Folder changes are written once; renames run through `herdr-app do`.
If the app refuses a rename, the action stays pending, a line naming the action and the app output goes
to stderr, and `apply` exits 1.

### ensure

Gets or creates a space with the given name and files it into a folder. The folder is `--folder`, or
the spec folder whose prefix matches `--name`. If the space exists and is already filed elsewhere, it
is not moved and a warning is printed. Otherwise a new space is created and filed.

## Exit codes

- 0: nothing to do (plan) / done (apply, ensure)
- 1: usage, spec, or app error (missing `herdr-app`, output it cannot parse, or an action the app refused)
- 2: plan has actions
- 3: Herdr App did not answer (nonzero exit, timeout, or a signal)
- 4: folders file changed between read and write (nothing written)

## Safety rules

- `apply` with no `--only` applies only safe actions. Refile, prefix, and note actions stay pending
  unless listed with `--only`.
- The folders file is re-read immediately before writing; if its `at` changed, nothing is written and
  the command exits 4.
- Writes are atomic (temp file in the same directory plus rename) and bump `at`.
- Remote-machine spaces are ignored everywhere.
- No live write happens during `plan`.

## Concurrency

`herdr-org` re-checks the folders file's `at` stamp right before it writes and exits 4 if another
writer changed it. The check sees only writes that reached the file before it ran: a sidebar change
the mod has not written yet, or one that lands between the check and the write, is not detected and
is overwritten. Exit 4 means `herdr-org` wrote nothing; when `ensure` exits 4 after it
created a space, that space stays unfiled until the rerun. The space-folders-next mod keeps folders in
memory and rereads the file every 15 s, so a change made in the sidebar within those seconds can
replace what an `apply` wrote; running `apply` again redoes it.

## Neutral example

Folders "Work", "Side", "Archive" with prefixes "Work:" and "Side:". See the spec above.