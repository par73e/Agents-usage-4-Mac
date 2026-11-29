// The fill of a bar that is split by agent. It is one gradient: each agent's
// colour covers its own share, and where one agent hands over to the next the
// colour changes on a straight line, with no blend. Drawing the agents as
// pieces of their own left a thin light seam where two met: each piece is
// painted on its own, and where an edge falls between two pixels the
// background shows through. One gradient has no such edges, and the top and
// the bottom of the bar run straight from end to end. Pure: no React, so
// tests can import it.
const COLOURS = {
  codex: ["var(--agent-codex-start)", "var(--agent-codex-end)"],
  claude: ["var(--agent-claude)"],
  antigravity: ["var(--agent-antigravity-start)", "var(--agent-antigravity-mid1)", "var(--agent-antigravity-mid2)", "var(--agent-antigravity-end)"],
  unknown: ["var(--chart-8)"],
};

// A place along the bar, as a stop writes it. An agent that ends a bar and the
// one after it write the same place in the same way, so their two stops make
// one straight line.
const place = at => at <= 0 ? "0%" : at >= 100 ? "100%" : `${Number(at.toFixed(4))}%`;

// ``parts`` is ``[{ agent, share }]`` with shares in any unit. Each is taken as
// a share of their sum, so the fill always covers the whole bar.
export function agentGradient(parts = []) {
  const shown = parts.filter(part => part.share > 0);
  const whole = shown.reduce((sum, part) => sum + part.share, 0);
  if (!whole) return "none";
  const stops = [];
  let from = 0;
  shown.forEach((part, index) => {
    // The last agent closes the bar at its end, whatever rounding came before.
    const to = index === shown.length - 1 ? 100 : from + part.share / whole * 100;
    const colours = COLOURS[part.agent] || COLOURS.unknown;
    // Where each of the agent's colours sits: the first at the start of its
    // share, the last at its end. An agent of one colour is a flat stretch.
    const points = colours.length === 1 ? [colours[0], colours[0]] : colours;
    points.forEach((colour, n) => stops.push(`${colour} ${place(from + (to - from) * n / (points.length - 1))}`));
    from = to;
  });
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}
