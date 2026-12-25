import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readDsn } from "../src/api.ts";
import { connectivity, requiredConnectionsOf, netRequiredConnections, type Connectivity } from "../src/drc/connect.ts";
import { buildLattice } from "../src/lattice/index.ts";
import type { Barrel, Layout, Pad, Pour, Pt } from "../spec/types/layout.ts";
import type { Connection } from "../spec/types/results.ts";
import { synthLayout } from "./helpers/synth.ts";

/** Independent old complete-graph Kruskal oracle, exact original edge order and anchors. */
function kruskalOracle(c: Connectivity, net: number): Connection[] {
  const nc = c.nets[net];
  if (!nc) return [];
  const components = nc.terminal.map(ci => nc.components[ci]!.flatMap(id => {
    const it = c.items.get(id)!;
    const pts: readonly Pt[] = it.cat === "pad" ? [(it.ref as Pad).at]
      : it.cat === "barrel" ? [(it.ref as Barrel).at]
      : it.cat === "pour" ? (it.ref as Pour).outline : [];
    return pts.map(p => ({ id, p }));
  }));
  type Edge = { d2: number; from: number; to: number; i: number; j: number };
  const cmp = (x: Edge, y: Edge) => x.d2 - y.d2 || x.from - y.from || x.to - y.to;
  const edges: Edge[] = [];
  for (let i = 0; i < components.length; i++) {
    for (let j = i + 1; j < components.length; j++) {
      let best: Edge | undefined;
      for (const a of components[i]!) for (const b of components[j]!) {
        const d2 = (a.p.x - b.p.x) ** 2 + (a.p.y - b.p.y) ** 2;
        const edge = { d2, from: Math.min(a.id, b.id), to: Math.max(a.id, b.id), i, j };
        if (!best || cmp(edge, best) < 0) best = edge;
      }
      if (best) edges.push(best);
    }
  }
  edges.sort(cmp);
  const groups = components.map((_, index) => index);
  const result: Connection[] = [];
  for (const e of edges) {
    const a = groups[e.i]!, b = groups[e.j]!;
    if (a === b) continue;
    for (let k = 0; k < groups.length; k++) if (groups[k] === b) groups[k] = a;
    result.push({ net, from: e.from, to: e.to, airlineLu: Math.sqrt(e.d2) });
    if (result.length === components.length - 1) break;
  }
  return result;
}

function compare(layout: Layout): void {
  const lattice = buildLattice(layout);
  const conn = connectivity(layout, lattice);
  for (const n of layout.nets) {
    const expected = kruskalOracle(conn, n.id);
    expect(requiredConnectionsOf(conn, n.id)).toEqual(expected);
    expect(netRequiredConnections(layout, lattice, n.id)).toEqual(expected);
  }
}

describe("implicit terminal MST", () => {
  test("dense equal-distance grid with many terminals preserves every selected edge and its order", () => {
    const base = synthLayout({ seed: 1, parts: 1, tracks: 0, barrels: 0 });
    const pads: Pad[] = Array.from({ length: 1024 }, (_, i) => ({
      id: i + 1, part: 0, pinName: String(i + 1), net: 0, form: 0,
      at: { x: (i % 32) * 20000, y: Math.floor(i / 32) * 20000 },
      rotationDeg: 0, side: "front", sheets: [0], kind: 1, hold: "locked",
    }));
    const layout: Layout = {
      ...base, pads, tracks: [], barrels: [], pours: [], fences: [], rim: null,
      nets: [{ id: 0, name: "GND", group: 0, pads: pads.map(p => p.id) }],
    };
    compare(layout);
    // Reversed source order cannot affect ties or the returned sequence.
    compare({ ...layout, pads: pads.slice().reverse() });
    const lat = buildLattice(layout);
    const c = connectivity(layout, lat);
    expect(requiredConnectionsOf(c, 0)).toHaveLength(1023);
    // An anchorless terminal component contributes no edges, just as on the old complete graph.
    const nc = c.nets[0]!;
    nc.terminal.unshift(nc.components.length);
    nc.components.push([]);
    expect(requiredConnectionsOf(c, 0)).toEqual(kruskalOracle(c, 0));
  });

  test("seeded mixed copper components, multiple anchors and pour vertices match Kruskal", () => {
    for (let seed = 1; seed <= 20; seed++) compare(synthLayout({ seed, parts: 10, tracks: 20, barrels: 8 }));
  });

  test("bundled real DSN fixtures, both routed and unrouted, match Kruskal", () => {
    for (const name of ["cm5-carrier", "Issue026-J2_reference", "Issue103-Board-Routed", "Issue103-Board-Unrouted"]) {
      const parsed = readDsn(readFileSync(new URL("../spec/acceptance/boards/" + name + ".dsn", import.meta.url), "utf8"));
      if (!parsed.ok) throw new Error("could not read fixture: " + name);
      compare(parsed.layout);
    }
  });
});
