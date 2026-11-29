// The fill of a bar that is split by agent. It is one gradient: each agent's
// colour covers its own share, and where one agent hands over to the next the
// two are blended over a few pixels. The bar then reads as one flow, and no
// seam can open between two pieces. Pure: no React, so tests can import it.
const COLOURS = {
  codex: ["var(--agent-codex-start)", "var(--agent-codex-end)"],
  claude: ["var(--agent-claude)"],
  antigravity: ["var(--agent-antigravity-start)", "var(--agent-antigravity-mid1)", "var(--agent-antigravity-mid2)", "var(--agent-antigravity-end)"],
  unknown: ["var(--chart-8)"],
};

// Half the width of the blend at a joint: short next to a long bar, and never
// more than itself on a short one.
const BLEND = "min(0.6%, 6px)";
// The halfway colour of a joint. It is mixed by hue, which keeps it bright:
// mixing orange and blue straight gives a dull grey.
const blend = (before, after) => `color-mix(in oklch, ${before} 50%, ${after})`;

// ``parts`` is ``[{ agent, share }]`` with shares in any unit. Each is taken as
// a share of their sum, so the fill always covers the whole bar.
export function agentGradient(parts = []) {
  const shown = parts.filter(part => part.share > 0);
  const whole = shown.reduce((sum, part) => sum + part.share, 0);
  if (!whole) return "none";
  let at = 0, before = null;  // ``before``: the colour the previous agent ends on, and where its share ends
  const stops = [];
  shown.forEach((part, index) => {
    const colours = COLOURS[part.agent] || COLOURS.unknown;
    const from = at / whole * 100, to = (at + part.share) / whole * 100; at += part.share;
    const last = index === shown.length - 1;
    // Where each of the agent's colours sits along the whole bar: the first at the start of its share, the last at the end.
    colours.forEach((colour, n) => {
      const first = n === 0, end = n === colours.length - 1;
      if (first && before) {
        // A joint: the colour before it, half and half at it, and the colour after it.
        stops.push(`${before.colour} calc(${before.at}% - ${BLEND})`, `${blend(before.colour, colour)} ${before.at}%`, `${colour} calc(${before.at}% + ${BLEND})`);
      } else if (!end || last) {
        // A colour inside a share sits at its place along it, written to four decimals.
        stops.push(`${colour} ${first ? "0%" : end ? "100%" : `${(from + (to - from) * n / (colours.length - 1)).toFixed(4)}%`}`);
      }
      // The last colour of an agent that is not the last one is placed by the joint that follows it.
    });
    // An agent of one colour that ends the bar has to close it itself.
    if (last && colours.length === 1) stops.push(`${colours[0]} 100%`);
    before = { colour: colours.at(-1), at: to };
  });
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}
