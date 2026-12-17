// Space avatar marks: layoutOptions().space_marks chooses color (default) or
// letter monograms. Pure helpers so tests can cover the visible difference.

export function markKind(value) {
  return value === "letter" ? "letter" : "color";
}

// Two letters for a space: its first two words, or a lone word's first letter
// and first consonant after it. The home space, "~", is its own mark.
export function monogram(name) {
  if (name === "~") return "~";
  const words = name
    .trim()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/^\s*(repo|init)\s*:\s*/i, "")
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s\-_.:]+/)
    .filter(Boolean);
  if (!words.length) return "?";
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  const chars = [...words[0]];
  const consonant = chars.slice(1).find((c) => /[b-df-hj-np-tv-z]/i.test(c));
  return (chars[0] + (consonant ?? chars[1] ?? "")).toUpperCase();
}

// A hex color moved a fraction of the way to white.
export function lighten(hex, amount) {
  const mix = (i) => {
    const c = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    return Math.round(c + (255 - c) * amount).toString(16).padStart(2, "0");
  };
  return `#${mix(0)}${mix(1)}${mix(2)}`;
}

export function avatarSpec(name, hex, size = 18, mark = "color") {
  const big = size >= 28;
  if (markKind(mark) === "letter") {
    return {
      kind: "letter",
      bg: hex + "29",
      textColor: lighten(hex, 0.12),
      fontSize: big ? 11.5 : 10.5,
      glyph: monogram(name),
    };
  }
  return {
    kind: "color",
    bg: hex + "1f",
    dotSize: big ? 10 : 7,
    dotColor: hex,
  };
}
