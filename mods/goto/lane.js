// Resolve lane relationships from the full terminal list, including terminals without a visible pane.
const machineOf = (term) => {
  if (term.machine != null || term.machine_id != null) return term.machine ?? term.machine_id;
  const slash = term.address?.indexOf("/");
  return slash > 0 ? term.address.slice(0, slash) : "";
};
const referenceOf = (value) => typeof value === "string" ? value : value?.address ?? value?.terminal ?? value?.id ?? "";
const qualifiedMachine = (value) => {
  if (typeof value !== "string") return "";
  const at = value.search(/[/:]/);
  return at > 0 ? value.slice(0, at) : "";
};
const unqualified = (value, machine) => typeof value === "string"
  && (value.startsWith(`${machine}/`) || value.startsWith(`${machine}:`))
  ? value.slice(machine.length + 1) : value;
export const laneBadge = (role) => role === "coordinator" ? "◈ coord" : role === "driver" ? "↳ driver" : role === "unit" ? "· unit" : "";

export function laneMetadata(terminals) {
  const all = terminals ?? [];
  const byIdentity = new Map(all.map((term) => [`${machineOf(term)}\0${term.address}`, term]));
  const children = new Set();
  const resolve = (ref, machine) => {
    const value = referenceOf(ref);
    if (!value) return null;
    const targetMachine = typeof ref === "object" && ref.machine != null ? ref.machine : machine ?? "";
    if (byIdentity.has(`${targetMachine}\0${value}`)) return byIdentity.get(`${targetMachine}\0${value}`);
    const refMachine = qualifiedMachine(value);
    const candidates = all.filter((term) => {
      const termMachine = machineOf(term);
      if (refMachine) return refMachine === termMachine
        && unqualified(term.address, termMachine) === unqualified(value, termMachine);
      return termMachine === targetMachine
        && unqualified(term.address, termMachine) === unqualified(value, termMachine);
    });
    if (candidates.length === 1) return candidates[0];
    if (!targetMachine) {
      const qualified = all.filter((term) => term.address === value);
      if (qualified.length === 1) return qualified[0];
    }
    return null;
  };
  const parentOf = new Map();
  for (const term of all) {
    const ref = term.labels?.lane_of ?? term.parent;
    const parent = resolve(ref, machineOf(term));
    if (parent && parent !== term) {
      parentOf.set(term, parent);
      children.add(parent);
    }
  }
  const result = new Map();
  for (const term of all) {
    const labels = term.labels ?? {};
    const parent = parentOf.get(term);
    const lane = labels.lane_name || parent?.labels?.lane_name || "";
    const state = labels.lane_state || "";
    const mode = String(labels.lane_mode ?? "").toLowerCase();
    const title = [term.title, labels["agent.title"], labels["session.title"], labels["claude.title"], labels["codex.title"]].filter(Boolean).join(" ");
    const role = ["coordinator", "driver", "unit"].includes(mode)
      ? mode
      : /\bcoordinator\b/i.test(title) ? "coordinator"
        : children.has(term) ? "coordinator"
          : parent || lane || state || labels.lane_note ? "driver" : "";
    result.set(`${machineOf(term)}\0${term.address}`, {
      role, lane, state, note: labels.lane_note ?? "",
    });
  }
  return {
    get(address, machine = "") {
      if (typeof address !== "string" || !address) return { role: "", lane: "", state: "", note: "", parent: null };
      let term = byIdentity.get(`${machine}\0${address}`);
      if (!term) {
        const addressMachine = qualifiedMachine(address);
        const candidates = all.filter((entry) => {
          const termMachine = machineOf(entry);
          return addressMachine
            ? addressMachine === termMachine && unqualified(entry.address, termMachine) === unqualified(address, termMachine)
            : termMachine === machine && unqualified(entry.address, termMachine) === unqualified(address, termMachine);
        });
        if (candidates.length === 1) [term] = candidates;
      }
      if (!term) return { role: "", lane: "", state: "", note: "", parent: null };
      const own = result.get(`${machineOf(term)}\0${term.address}`);
      const parent = parentOf.get(term);
      return {
        ...own,
        parent: parent ? result.get(`${machineOf(parent)}\0${parent.address}`) : null,
      };
    },
  };
}
