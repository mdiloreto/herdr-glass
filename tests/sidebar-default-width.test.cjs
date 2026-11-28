const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const GLASS_LAYOUTS = ["layouts/glass.json", "layouts/glass-insights.json"];
const RAIL_WIDTH = 47;

const SIDEBAR_TOGGLE_MODS = [
  { relPath: "mods/rail-next/views/agents.js", fnName: "toggleSidebar" },
  { relPath: "mods/better-sidebar-rail/views/agents.js", fnName: "toggleSidebar" },
  { relPath: "mods/tui-prefix/main.js", fnName: "toggleSidebarRail" },
];

function findNode(node, id) {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  if (!Array.isArray(node.children)) return null;
  for (const child of node.children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function extractFunctionBody(source, fnName, label) {
  const start = source.indexOf(`function ${fnName}(`);
  assert.ok(start >= 0, `${label}: missing function ${fnName}`);
  const braceStart = source.indexOf("{", start);
  assert.ok(braceStart >= 0, `${label}: missing opening brace for ${fnName}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  assert.fail(`${label}: unterminated function ${fnName}`);
}

for (const relPath of GLASS_LAYOUTS) {
  const layout = JSON.parse(fs.readFileSync(path.join(root, relPath), "utf8"));

  test(`${relPath}: defaults left sidebar width to ${RAIL_WIDTH}px within [min, max]`, () => {
    const sidebar = findNode(layout, "sidebar");
    assert.ok(sidebar, `${relPath}: missing "sidebar" node`);
    assert.equal(
      sidebar.size?.px,
      RAIL_WIDTH,
      `${relPath}: sidebar.size.px must be ${RAIL_WIDTH}`,
    );
    assert.equal(typeof sidebar.min, "number", `${relPath}: sidebar.min must be a number`);
    assert.equal(typeof sidebar.max, "number", `${relPath}: sidebar.max must be a number`);
    assert.ok(
      sidebar.min <= RAIL_WIDTH && RAIL_WIDTH <= sidebar.max,
      `${relPath}: ${RAIL_WIDTH}px must be within [${sidebar.min}, ${sidebar.max}]`,
    );
  });
}

for (const { relPath, fnName } of SIDEBAR_TOGGLE_MODS) {
  const source = fs.readFileSync(path.join(root, relPath), "utf8");

  test(`${relPath}: ${fnName}() collapses sidebar to ${RAIL_WIDTH}px and keeps 268px expanded fallback`, () => {
    const body = extractFunctionBody(source, fnName, relPath);
    assert.match(
      body,
      /\?\s*\(shared\("sidebar\.width"\)\s*\?\?\s*268\)\s*:\s*47\b/,
      `${relPath}: ${fnName}() must expand to shared("sidebar.width") ?? 268 and collapse to ${RAIL_WIDTH}`,
    );
    assert.doesNotMatch(
      source,
      /window\(\)\?\.platform\s*===\s*["']macos["']\s*\?\s*76\s*:\s*44/,
      `${relPath}: must not leave legacy macOS 76/44 platform ternary`,
    );
  });
}
