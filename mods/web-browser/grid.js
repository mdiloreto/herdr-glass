// Harmonic grid split planner for opening a new web pane in a balanced layout.

const ASPECT_RATIO = 1.6;
const AREA_EPSILON = 1e-4;

export function stripMachinePrefix(id, machine) {
  if (typeof id !== "string") return "";
  if (typeof machine === "string" && machine && id.startsWith(`${machine}/`)) {
    return id.slice(machine.length + 1);
  }
  return id;
}

export function layoutRects(node, rect = { x: 0, y: 0, w: 1, h: 1 }, out = new Map()) {
  if (!node || typeof node !== "object") return out;
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) {
    if (typeof node.id === "string" && node.id) {
      out.set(node.id, { id: node.id, ...rect, area: rect.w * rect.h });
    }
    return out;
  }
  const weights = children.map((child) => {
    const w = child?.size?.weight;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 1;
  });
  const total = weights.reduce((sum, w) => sum + w, 0) || children.length;
  let offset = 0;
  for (let i = 0; i < children.length; i += 1) {
    const share = weights[i] / total;
    const childRect = node.type === "column"
      ? { x: rect.x, y: rect.y + offset * rect.h, w: rect.w, h: rect.h * share }
      : { x: rect.x + offset * rect.w, y: rect.y, w: rect.w * share, h: rect.h };
    layoutRects(children[i], childRect, out);
    offset += share;
  }
  return out;
}

export function chooseHarmonicSplit({ sourcePaneId, tabPanes = [], layoutRoot = null, machine = null }) {
  const list = Array.isArray(tabPanes)
    ? tabPanes.filter((p) => typeof p?.pane === "string" && p.pane)
    : [];
  if (list.length <= 1) {
    return { pane: sourcePaneId, direction: "right" };
  }

  const rects = layoutRoot ? layoutRects(layoutRoot) : new Map();
  const candidates = list.map((p, idx) => ({
    pane: p.pane,
    idx,
    rect: rects.get(stripMachinePrefix(p.pane, machine)) ?? rects.get(p.pane) ?? null,
  }));

  if (candidates.every((c) => c.rect !== null)) {
    candidates.sort((a, b) => {
      if (Math.abs(b.rect.area - a.rect.area) > AREA_EPSILON) {
        return b.rect.area - a.rect.area;
      }
      const aIsSource = a.pane === sourcePaneId ? 1 : 0;
      const bIsSource = b.pane === sourcePaneId ? 1 : 0;
      if (aIsSource !== bIsSource) return aIsSource - bIsSource;
      return a.idx - b.idx;
    });
    const best = candidates[0];
    const direction = best.rect.w * ASPECT_RATIO >= best.rect.h ? "right" : "down";
    return { pane: best.pane, direction };
  }

  const others = list.filter((p) => p.pane !== sourcePaneId);
  const adjacent = others[0]?.pane ?? sourcePaneId;
  if (list.length === 2) return { pane: adjacent, direction: "down" };
  if (list.length === 3) return { pane: list[0].pane, direction: "down" };
  return { pane: adjacent, direction: list.length % 2 === 0 ? "right" : "down" };
}

export async function fetchTabLayoutRoot({ machine, space, tab, execFn, timeout = 2500 }) {
  if (!tab || typeof execFn !== "function") return null;
  const cmd = [
    'hc_bin=$(command -v hc || { test -x "$HOME/.local/bin/hc" && printf "%s" "$HOME/.local/bin/hc"; })',
    '[ -n "$hc_bin" ] || exit 1',
    'printf \'{"jsonrpc":"2.0","id":1,"method":"doc.get","params":{"name":"herdr-app"}}\\n\' | "$hc_bin" connect | head -n 1',
  ].join("; ");
  try {
    const res = await execFn("sh", ["-c", cmd], { on: machine, timeout });
    if (!res || res.code !== 0 || !res.stdout?.trim()) return null;
    const reply = JSON.parse(res.stdout.trim().split(/\r?\n/, 1)[0]);
    const doc = reply?.result?.value;
    if (!doc || !Array.isArray(doc.spaces)) return null;
    const localTab = stripMachinePrefix(tab, machine);
    const localSpace = space ? stripMachinePrefix(space, machine) : null;
    for (const sp of doc.spaces) {
      if (localSpace && sp?.id !== localSpace) continue;
      const found = sp?.tabs?.find((t) => t?.id === localTab);
      if (found?.root) return found.root;
    }
    for (const sp of doc.spaces) {
      const found = sp?.tabs?.find((t) => t?.id === localTab);
      if (found?.root) return found.root;
    }
  } catch {
    return null;
  }
  return null;
}
