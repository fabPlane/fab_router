/** Small reproducible compute benchmark: run in fresh processes with Bun, on base and topic branch. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { requiredConnections, readDsn } from "../../src/api.ts";
import type { Layout, Pad } from "../../spec/types/layout.ts";
import { synthLayout } from "../../test/helpers/synth.ts";

const target = process.argv[2] ?? "large";
const loops = Number(process.argv[3] ?? 5);
const base = synthLayout({ seed: 1, parts: 1, tracks: 0, barrels: 0 });
const pads: Pad[] = Array.from({ length: 1024 }, (_, i) => ({
  id: i + 1, part: 0, pinName: String(i + 1), net: 0, form: 0,
  at: { x: (i % 32) * 20000, y: Math.floor(i / 32) * 20000 },
  rotationDeg: 0, side: "front", sheets: [0], kind: 1, hold: "locked",
}));
const synth: Layout = {
  ...base, pads, tracks: [], barrels: [], pours: [], fences: [], rim: null,
  nets: [{ id: 0, name: "GND", group: 0, pads: pads.map(p => p.id) }],
};
const layout = target === "large" ? synth : (() => {
  const read = readDsn(readFileSync(new URL("../../spec/acceptance/boards/" + target + ".dsn", import.meta.url), "utf8"));
  if (!read.ok) throw new Error("read DSN failed");
  return read.layout;
})();
const hash = createHash("sha256");
let edges = 0;
for (let i = 0; i < loops; i++) {
  const required = requiredConnections(layout);
  edges = required.length;
  hash.update(JSON.stringify(required));
}
const cpu = process.cpuUsage();
console.log(JSON.stringify({
  target, loops, edges, hash: hash.digest("hex"), maxRssKiB: process.resourceUsage().maxRSS,
  cpuMs: (cpu.user + cpu.system) / 1000,
}));
