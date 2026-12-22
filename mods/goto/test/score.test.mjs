// Plain node, no dependencies: node test/score.test.mjs
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { fuzzy, parseQuery, inScope, scoreItem, rank, orderEmpty, stripOsc, stripCodexSuffix, plainLine, WEIGHTS } from "../score.js";

const item = (id, kind, label, extra = {}, rest = []) => ({
  id, kind, status: null, ...extra,
  fields: [{ name: "label", text: label }, ...rest],
});
const ids = (list) => list.map((r) => r.item.id);

// In-order letters: matches only when every letter follows the one before.
assert.deepEqual(fuzzy("fre", "Finish release").hits, [0, 7, 8]);
assert.equal(fuzzy("rf", "Finish release"), null);
assert.equal(fuzzy("xyz", "Finish release"), null);
assert.deepEqual(fuzzy("fr", "Finish release").hits, [0, 7]);
// Matching and highlighting use accent-folded Unicode code-point positions.
assert.deepEqual(fuzzy("cafe", "Café ☕").hits, [0, 1, 2, 3]);
assert.deepEqual(fuzzy("e", "Cafe\u0301").hits, [3]);
assert.deepEqual(fuzzy("b", "a😀b").hits, [2]);
assert.deepEqual(fuzzy("b", "😀a😀b").hits, [3]);
assert.deepEqual(fuzzy("😀", "a😀b").hits, [1]);
assert.deepEqual(fuzzy("e", "a😀e\u0301").hits, [2]);
assert.equal(stripOsc("Codex title\u001b]0;Codex — work\u0007"), "Codex title");
assert.equal(stripCodexSuffix("Feature title | mateod"), "Feature title");
assert.equal(stripCodexSuffix("Feature  title   |   mateod"), "Feature  title");

// Word starts and runs rank higher: "fr" is the F and R of "Finish release", not the f..r inside "fix-error-reporter".
const words = [item("a", "pane", "fix-error-reporter"), item("b", "pane", "Finish release")];
assert.deepEqual(ids(rank(words, "fr")), ["b", "a"]);
// A run beats scattered letters.
const runs = [item("a", "pane", "deploy-staging-api"), item("b", "pane", "api deploy")];
assert.deepEqual(ids(rank(runs, "api")), ["b", "a"]);

// Case and spaces in the query do not matter.
assert.deepEqual(ids(rank([item("a", "pane", "Finish release")], parseQuery("FIN rel").q)), ["a"]);
// Query words can be satisfied by different indexed fields, and every word is required.
const splitFields = item("split", "pane", "Café", {}, [
  { name: "branch", text: "feature/search" }, { name: "pr", text: "#42 Unicode" },
]);
assert.equal(scoreItem("cafe search", splitFields).field, "label");
assert.deepEqual(scoreItem("cafe search", splitFields).hits, [0, 1, 2, 3]);
assert.equal(scoreItem("cafe missing", splitFields), null);
assert.deepEqual(ids(rank([splitFields], "cafe #42")), ["split"]);
const fragmentBonus = item("fragments", "pane", "unrelated", {}, [{ name: "branch", text: "release" }]);
assert.ok(scoreItem("unrelated release", fragmentBonus).score > scoreItem("unrelated", fragmentBonus).score);
const concatenated = item("concat", "pane", "unrelated", {}, [
  { name: "branch", text: "release" }, { name: "report", text: "u n r e l a t e d r e l e a s e" },
]);
assert.ok(Math.abs(scoreItem("unrelated release", concatenated).score / scoreItem("unrelated release", fragmentBonus).score - 1.05) < 1e-9);
const union = scoreItem("abcdefghijklmnop cafe", item("union", "pane", "Café", {}, [{ name: "note", text: "abcdefghijklmnop" }]));
assert.equal(union.field, "label");
assert.deepEqual(union.hits, [0, 1, 2, 3]);
assert.deepEqual([WEIGHTS.role, WEIGHTS.lane, WEIGHTS.note], [0.65, 0.55, 0.55]);

// Field weights: a label match beats the same match in a tab, a space or a branch.
const where = (name) => item(name, "pane", "unrelated", {}, [{ name, text: "billing" }]);
const byField = rank([where("branch"), where("space"), where("tab"), item("label", "pane", "billing")], "billing");
assert.deepEqual(ids(byField), ["label", "tab", "space", "branch"]);
// The best field wins, and the label's letters are lit only when the label matched.
const tabHit = scoreItem("bill", where("tab"));
assert.equal(tabHit.field, "tab");
assert.deepEqual(tabHit.hits, []);
assert.deepEqual(scoreItem("bil", item("x", "pane", "billing")).hits, [0, 1, 2]);
// A field that is long and weak never turns a match into a loss.
assert.ok(scoreItem("a", item("x", "pane", "x", {}, [{ name: "cwd", text: "~/a" + "b".repeat(200) }])).score > 0);
assert.equal(scoreItem("zzz", where("tab")), null);

// Scopes by the first character; the rest is the search.
assert.deepEqual(parseQuery("fix"), { scope: "all", q: "fix" });
assert.deepEqual(parseQuery("@fix up"), { scope: "pane", q: "fix up" });
assert.deepEqual(parseQuery("#Docs"), { scope: "tab", q: "docs" });
assert.deepEqual(parseQuery("#"), { scope: "tab", q: "" });
assert.deepEqual(parseQuery("#50docs"), { scope: "tab", q: "50docs" });
assert.deepEqual(parseQuery("  #50"), { scope: "tab", q: "", prNumber: 50 });
assert.deepEqual(parseQuery("/cloud"), { scope: "space", q: "cloud" });
assert.deepEqual(parseQuery("!"), { scope: "blocked", q: "" });
assert.deepEqual(parseQuery(">layout"), { scope: "palette", q: "layout" });
assert.deepEqual(parseQuery("  @x"), { scope: "pane", q: "x" });
assert.deepEqual(parseQuery(""), { scope: "all", q: "" });
// Only the first character counts.
assert.deepEqual(parseQuery("a@b"), { scope: "all", q: "a@b" });

const mixed = [
  item("p1", "pane", "one", { status: "blocked" }),
  item("p2", "pane", "two", { status: "idle" }),
  item("t1", "tab", "three", { status: "blocked" }),
  item("s1", "space", "four"),
];
const of = (scope) => mixed.filter((it) => inScope(it, scope)).map((it) => it.id);
assert.deepEqual(of("all"), ["p1", "p2", "t1", "s1"]);
assert.deepEqual(of("pane"), ["p1", "p2"]);
assert.deepEqual(of("tab"), ["t1"]);
assert.deepEqual(of("space"), ["s1"]);
assert.deepEqual(of("blocked"), ["p1"]);

const exactPr = { number: 50, title: "Fix sidebar" };
const otherPr = { number: 150, title: "Rework search" };
const pullRequests = [
  item("label-only", "tab", "PR #50"),
  item("another-number", "tab", "Other", { prs: [otherPr] }),
  item("matching-pane", "pane", "Pane", { prs: [exactPr] }),
  item("matching-tab", "tab", "Tab", { prs: [otherPr, exactPr] }),
];
const searchPr = (raw) => {
  const { scope, q, prNumber } = parseQuery(raw);
  return rank(pullRequests.filter((it) => inScope(it, scope)), q, [], prNumber);
};
assert.deepEqual(ids(searchPr("#50")), ["matching-tab"]);
assert.equal(searchPr("#50 fix side")[0]?.pr, exactPr);
assert.deepEqual(ids(searchPr("#50 search")), [], "title words must match PR #50 itself");
assert.deepEqual(ids(searchPr("#150")), ["another-number", "matching-tab"]);

// Recency breaks a tie, newest visit first; no visit comes last, in the order given.
const same = [item("a", "pane", "build"), item("b", "pane", "build"), item("c", "pane", "build"), item("d", "pane", "build")];
assert.deepEqual(ids(rank(same, "build", ["c", "a"])), ["c", "a", "b", "d"]);
assert.deepEqual(ids(rank(same, "build")), ["a", "b", "c", "d"]);
// It never outranks a better match.
assert.deepEqual(ids(rank([item("a", "pane", "xbuild"), item("b", "pane", "build")], "build", ["a"])), ["b", "a"]);

// Empty query: back first, then blocked, then visited (newest first), then ctrl-1..9 order, then as given.
const empty = [
  item("r1", "pane", "r1", { terminal: "t9" }),
  item("r2", "pane", "r2", { terminal: "t2" }),
  item("v1", "pane", "v1", { terminal: "t5" }),
  item("v2", "pane", "v2", { terminal: "t6" }),
  item("bk", "pane", "bk", { terminal: "t7" }),
  item("bl", "pane", "bl", { terminal: "t8", status: "blocked" }),
  item("bl2", "pane", "bl2", { terminal: "t1", status: "blocked" }),
];
const shown = orderEmpty(empty, { recent: ["v2", "v1"], order: ["t1", "t2"], back: "bk" }).map((it) => it.id);
assert.deepEqual(shown, ["bk", "bl2", "bl", "v2", "v1", "r2", "r1"]);
// A blocked pane that is also the back target is still first as the back row.
assert.equal(orderEmpty(empty, { back: "bl" })[0].id, "bl");

// Mixed ASCII + non-ASCII symbols/accents preserve exact code-point highlight indexes.
assert.deepEqual(fuzzy("pr cafe", "◈ PR#32160 Café").hits, [2, 3, 10, 11, 12, 13, 14]);
assert.deepEqual(fuzzy("eclair", "Éclair").hits, [0, 1, 2, 3, 4, 5]);
assert.deepEqual(fuzzy("uber", "Über").hits, [0, 1, 2, 3]);
assert.deepEqual(fuzzy("cafe", "Cafe\u0301").hits, [0, 1, 2, 3]);
assert.deepEqual(fuzzy("ae", "a😀e\u0301").hits, [0, 2]);
assert.equal(scoreItem("pr cafe", item("mixed", "pane", "◈ PR#32160 Café")).field, "label");
assert.deepEqual(scoreItem("pr cafe", item("mixed", "pane", "◈ PR#32160 Café")).hits, [2, 3, 11, 12, 13, 14]);

// ASCII fast-path multi-word scoring and label hit highlighting.
const asciiMulti = item("ascii", "pane", "Finish Release Pipeline", {}, [
  { name: "branch", text: "feat/goto-fast-path" },
  { name: "cwd", text: "~/vscode/herdr-glass" },
]);
const asciiScored = scoreItem("fin pipe", asciiMulti);
assert.equal(asciiScored.field, "label");
assert.deepEqual(asciiScored.hits, [0, 1, 2, 15, 16, 17, 18]);
const asciiSplit = scoreItem("fin glass", asciiMulti);
assert.equal(asciiSplit.field, "label");
assert.deepEqual(asciiSplit.hits, [0, 1, 2]);

// Non-ASCII query against ASCII text returns null.
assert.equal(fuzzy("😀", "plain ascii label"), null);
assert.equal(fuzzy("◈", "plain ascii label"), null);
assert.equal(scoreItem("😀", item("plain", "pane", "plain ascii label")), null);
assert.deepEqual(rank([asciiMulti], "   "), []);

// Repeated scoring on a realistic large dataset (33 spaces / 80 tabs / 113 panes).
const largeItems = [];
for (let si = 0; si < 33; si++) {
  const tabCount = si === 0 ? 5 : si === 12 ? 13 : 2;
  largeItems.push(item(`space:sp-${si}`, "space", `Init:workspace-project-${si}`, {}, [
    { name: "branch", text: "main" },
    { name: "cwd", text: "~/vscode/cloud-native" },
  ]));
  for (let ti = 0; ti < tabCount; ti++) {
    const paneCount = ti === 0 ? 2 : 1;
    largeItems.push(item(`tab:tb-${si}-${ti}`, "tab", `· PR#${32000 + si * 10 + ti} Lane Ticket SC-5970${si}${ti}`, {}, [
      { name: "space", text: `Init:workspace-project-${si}` },
      { name: "branch", text: `sc-597023/fix-workspace-issue-${si}-${ti}` },
      { name: "note", text: `Investigating security triage and deployment checks for ticket ${si}` },
    ]));
    for (let pi = 0; pi < paneCount; pi++) {
      largeItems.push(item(`pane:p-${si}-${ti}-${pi}`, "pane", `◈ PR#${32000 + si * 10 + ti} Security Triage Lane ${si}-${ti}`, {}, [
        { name: "tab", text: `· PR#${32000 + si * 10 + ti} Lane Ticket SC-5970${si}${ti}` },
        { name: "space", text: `Init:workspace-project-${si}` },
        { name: "branch", text: `sc-597023/fix-workspace-issue-${si}-${ti}` },
        { name: "cwd", text: `~/vscode/cloud-native/.worktrees/sc-597023-workspace-${si}-${ti}-${pi}` },
        { name: "note", text: `Investigating security triage and deployment checks for ticket ${si}` },
        { name: "pr", text: `#${32000 + si * 10 + ti} fix(pkg-workspace-api): resolve credential validation in selfhosted ${si}` },
      ]));
    }
  }
}
assert.equal(largeItems.filter((it) => it.kind === "space").length, 33);
assert.equal(largeItems.filter((it) => it.kind === "tab").length, 80);
assert.equal(largeItems.filter((it) => it.kind === "pane").length, 113);
const firstRun = rank(largeItems, "security fix");
const secondRun = rank(largeItems, "security fix");
assert.equal(firstRun.length, 193);
assert.deepEqual(ids(firstRun), ids(secondRun));
assert.deepEqual(firstRun.map((r) => r.hits), secondRun.map((r) => r.hits));

// Words: exact, prefix, glued words, substrings and typos outrank loose letter runs.
const autoSession = item("auto-session", "pane", "Fix panel auto-naming collisions");
const autoDecoy = item("auto-decoy", "pane", "Init:Automate-release");
for (const query of ["autoname", "auto name", "auto-name"]) {
  assert.equal(ids(rank([autoDecoy, autoSession], query))[0], "auto-session", query);
}
assert.ok(scoreItem("autoname", item("joined", "pane", "auto name fix")));
const typoHit = scoreItem("autoname", item("typo", "pane", "Fix auto naming"));
assert.equal(typoHit.field, "label");
assert.deepEqual(typoHit.hits, [4]);
assert.deepEqual(scoreItem("name", item("name-typo", "pane", "Fix naming")).hits, [4]);
assert.equal(scoreItem("nme", item("short-typo", "pane", "naming")), null);
assert.equal(scoreItem("nam1", item("digit-typo", "pane", "naming")), null);
assert.equal(scoreItem("xaming", item("first-letter", "pane", "naming")), null);

// Two edits score well below one: a session with auto-naming beats a label with Automate.
const automateLabel = item("automate", "pane", "Init:Automate-release");
const sessionAutoName = item("session", "pane", "Status Fix", {}, [
  { name: "session", text: "Fix panel auto-naming collisions" },
]);
for (const query of ["autoname", "auto-name"]) {
  assert.equal(ids(rank([automateLabel, sessionAutoName], query))[0], "session", query);
}

// Address matches only exact or prefix.
const addrItem = item("addr", "pane", "where", {}, [{ name: "address", text: "ab1c" }]);
assert.ok(scoreItem("ab1c", addrItem));
assert.ok(scoreItem("ab1", addrItem));
assert.equal(scoreItem("ab1cd", addrItem), null);
assert.equal(scoreItem("a1bc", addrItem), null);

// Title, report, earlier and address never match loosely.
for (const name of ["title", "report", "earlier"]) {
  assert.equal(scoreItem("aa", item(`no-loose-${name}`, "pane", "unrelated", {}, [{ name, text: "alpha" }])), null);
}
assert.ok(scoreItem("aa", item("loose-ok", "pane", "alpha")));
// Tight matches sort before loose-only results, which stay in the list at the end.
const looseOnly = item("loose-only", "pane", "a l z p h a");
assert.deepEqual(ids(rank([looseOnly, item("tight", "pane", "alpha")], "alpha")), ["tight", "loose-only"]);

// Non-loose hits use original code-point indexes, accents and emoji included.
assert.deepEqual(scoreItem("cafe", item("accent", "pane", "◈ Café 😀")).hits, [2, 3, 4, 5]);
assert.deepEqual(scoreItem("name", item("accent-typo", "pane", "Café naming")).hits, [5]);

// Matches found only in hidden fields carry why; ordinary matches do not.
const oldItem = item("old", "pane", "Current", {}, [{ name: "earlier", text: "Legacy Widget" }]);
assert.deepEqual(scoreItem("legacy", oldItem).why, { field: "earlier", text: "Legacy Widget" });
assert.equal(scoreItem("current", item("current", "pane", "Current")).why, undefined);

// A query missing a letter matches the candidate's longer prefix: "namng" for "naming", "qick" for "quick".
const looseDecoy = item("loose-decoy", "pane", "new apple mango nice goose");
const namingItem = item("naming", "pane", "naming");
assert.ok(scoreItem("namng", namingItem), "namng finds naming");
assert.equal(ids(rank([looseDecoy, namingItem], "namng"))[0], "naming", "namng beats the loose match");
const quickItem = item("quick", "pane", "quick");
const quickHit = scoreItem("qick", quickItem);
assert.equal(quickHit?.field, "label");
assert.deepEqual(quickHit?.hits, [0], "qick finds quick");
// An extra letter also finds the word, at its end or inside it.
for (const typo of ["namingg", "nnaming", "namming"]) assert.ok(scoreItem(typo, namingItem), `${typo} finds naming`);
assert.ok(scoreItem("quicck", quickItem), "quicck finds quick");
assert.ok(scoreItem("staginggg", item("staging", "pane", "staging")), "two extra letters find a whole word");
assert.equal(scoreItem("autoname", item("merge", "pane", "Current", {}, [{ name: "report", text: "auto merge" }])), null, "autoname does not find auto merge");
// Two-letter inside matches are not found in title, earlier and report; a two-letter word is.
const shortReport = item("short-report", "pane", "Current", {}, [{ name: "report", text: "waiting on ci" }]);
assert.equal(scoreItem("ai", shortReport), null, "ai is not inside the report");
assert.equal(scoreItem("nc", item("glued", "pane", "Current", {}, [{ name: "report", text: "n ci" }])), null, "nc is not glued across report words");
assert.ok(scoreItem("ci", shortReport), "ci is a word in the report");
assert.ok(scoreItem("on", shortReport), "on is a word in the report");
// stripCodexSuffix is linear on long space runs, and still strips normally.
const spaceRun = "x" + " ".repeat(30000) + "|" + " ".repeat(30000);
const t0 = performance.now();
assert.equal(stripCodexSuffix(spaceRun), spaceRun);
assert.ok(performance.now() - t0 < 200, "long space run without suffix is linear");
const spaceStrip = "x" + " ".repeat(30000) + "|" + " ".repeat(30000) + "mateod";
const t1 = performance.now();
assert.equal(stripCodexSuffix(spaceStrip), "x");
assert.ok(performance.now() - t1 < 200, "long space run with suffix is linear");
// plainLine: non-strings are empty; escape sequences, control characters, bidi controls and whitespace are handled.
assert.equal(plainLine(null), "");
assert.equal(plainLine(42), "");
assert.equal(plainLine("A\u001b]0;title\u0007B"), "AB");
assert.equal(plainLine("\u001b[31mred\u001b[0m"), "red");
assert.equal(plainLine("a\nb\tc"), "a b c");
assert.equal(plainLine("a\u200eb\u200fc"), "abc");
assert.equal(plainLine("  a \n  b  "), "a b");
assert.equal([...plainLine("x".repeat(400))].length, 300);
assert.equal(plainLine("a".repeat(5000) + "\u001b]0;x\u0007"), "a".repeat(300));
console.log("score.test.mjs: ok");
