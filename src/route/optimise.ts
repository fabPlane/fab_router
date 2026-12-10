/**
 * Optimiser — the post-routing quality pass (docs/DESIGN.md §6 `optimise.ts`; spec/behaviour/
 * scenarios/optimizer-monotonicity.md; contract R-6). It only ever makes the board *better*:
 *
 *   1. Single-Barrel elimination: drop any `free` router Barrel whose removal leaves connectivity
 *      intact (fewer Barrels).
 *   2. Angle-legal track shortening, 45° corner chamfering, and detoured-track re-routing: shorten
 *      `free` router Tracks while keeping exact clearance (R-1), angle legality, and connectivity.
 *   3. Via-chain elimination & reduction: trace maximal degree-≤2 `free` router chains carrying one
 *      or more Barrels, remove the chain through the Journal, and re-route with 0 vias (or fewer
 *      vias via high-via-cost layered A*). Keeps replacements strictly monotone in Barrels, global
 *      Track length (R-6), and connectivity.
 *   4. Final pull/chamfer cleanup on newly re-routed tracks.
 *
 * Every mutation passes the exact clearance predicate (R-1), never touches `held`/`locked` or
 * non-router items (R-2), never increases Barrel count, total Track length, or incomplete count
 * (R-6), respects `maxItems` (R-5), `optimizerEnabled`, `optimizerPasses`, `optimizerMaxItems`,
 * and `deadline`. Deterministic: nets and items visited in ascending id order.
 *
 * Public surface: OptimiseResult, runOptimise.
 */
import type { Barrel, Layout, Pad, Pour, Pt, Track } from "../../spec/types/layout.ts";
import type { RouteSettings } from "../../spec/types/settings.ts";
import type { Box } from "../geom/index.ts";
import { boxOfPts, dist2PtPt, pathLength, simplifyCollinear } from "../geom/index.ts";
import { barrelSheets, type Lattice } from "../lattice/index.ts";
import { netConnectivity, netIncompleteCount, netRequiredConnections, type ConnItem, type NetGraph } from "../drc/index.ts";
import type { Journal } from "./journal.ts";
import { barrelFitsOk, ignoreOf, pointFree, sweepClear, sweepClearOk, type IgnoreSet } from "./clear.ts";
import { resolveProfile, type BarrelCandidate, type Profile } from "./profile.ts";
import { pullPath } from "./pull.ts";
import { legaliseTrail, legShapedClear, trackPieces } from "./legalise.ts";
import { createQuilt } from "./quilt.ts";
import { isRippable } from "./ripup.ts";
import { aStar, aStarLayered, DIRS_4, DIRS_8, type EdgeCost, type LayeredSpace, type SearchSpace } from "./search.ts";
import { dropViaNear, pickBarrel } from "./via.ts";

export interface OptimiseResult { barrelsRemoved: number; tracksShortened: number }

const CLEAR_EDGE: EdgeCost = { blocked: false, extra: 0, rip: Object.freeze([]) as readonly number[] };
const OPT_MAX_REGION_CELLS = 180_000;
const OPT_MAX_POPS_SHEET = 14_000;
const OPT_MAX_POPS_LAYERED = 24_000;

function totalTrackLengthLu(layout: Layout): number {
  let sum = 0;
  for (const t of layout.tracks) sum += pathLength(t.pts);
  return sum;
}

function samePt(a: Pt, b: Pt): boolean { return a.x === b.x && a.y === b.y; }

function rimAllPts(layout: Layout): Pt[] {
  const rim = layout.rim;
  if (!rim) return [];
  const extra = (rim as typeof rim & { outers?: readonly (readonly Pt[])[] }).outers;
  const rings = extra && extra.length > 0 ? extra : [rim.outline];
  const pts: Pt[] = [];
  for (const r of rings) for (const p of r) pts.push(p);
  return pts;
}

function optCostScale(layout: Layout, profile: Profile): number {
  const luPerUm = layout.frame.luPerUm;
  const pitch = (profile.width + profile.maxSpacing) || Math.max(1, Math.round(200 * luPerUm));
  return Math.max(1, pitch / 8);
}

function optGridStep(layout: Layout, profile: Profile, from: Pt, to: Pt): number {
  const luPerUm = layout.frame.luPerUm;
  let pitch = profile.width + profile.maxSpacing;
  if (pitch < 1) pitch = Math.max(1, Math.round(100 * luPerUm));
  const span = Math.max(Math.abs(to.x - from.x), Math.abs(to.y - from.y));
  return Math.max(1, Math.min(pitch, Math.max(1, Math.floor(span / 2)) || pitch));
}

function optRegion(layout: Layout, from: Pt, to: Pt, step: number): { gx0: number; gy0: number; gx1: number; gy1: number; step: number } | undefined {
  const bb: Box = { x0: Math.min(from.x, to.x), y0: Math.min(from.y, to.y), x1: Math.max(from.x, to.x), y1: Math.max(from.y, to.y) };
  const bbW = bb.x1 - bb.x0, bbH = bb.y1 - bb.y0;
  const span = Math.max(bbW, bbH);
  // Keep fine routing pitch intact: never let region inflation coarsen `step` on long panel traces.
  const minInflate = Math.max(8 * step, Math.round(0.25 * span));
  const wantInflate = Math.max(12 * step, Math.round(0.8 * span));
  const maxSpanLu = Math.sqrt(OPT_MAX_REGION_CELLS) * step;
  const maxInflateNoCoarsen = Math.floor(Math.max(0, maxSpanLu - span) / 2);
  const inflate = Math.max(minInflate, Math.min(wantInflate, maxInflateNoCoarsen));
  let box: Box = { x0: bb.x0 - inflate, y0: bb.y0 - inflate, x1: bb.x1 + inflate, y1: bb.y1 + inflate };
  const rpts = rimAllPts(layout);
  if (rpts.length >= 2) {
    const rb = boxOfPts(rpts);
    box = {
      x0: Math.max(box.x0, rb.x0), y0: Math.max(box.y0, rb.y0),
      x1: Math.min(box.x1, rb.x1), y1: Math.min(box.y1, rb.y1),
    };
  }
  box = {
    x0: Math.min(box.x0, from.x, to.x), y0: Math.min(box.y0, from.y, to.y),
    x1: Math.max(box.x1, from.x, to.x), y1: Math.max(box.y1, from.y, to.y),
  };
  let st = step;
  const w = Math.max(1, box.x1 - box.x0), h = Math.max(1, box.y1 - box.y0);
  if ((w / st + 1) * (h / st + 1) > OPT_MAX_REGION_CELLS) {
    st = Math.ceil(Math.sqrt((w * h) / OPT_MAX_REGION_CELLS));
  }
  return {
    gx0: Math.floor((box.x0 - from.x) / st),
    gy0: Math.floor((box.y0 - from.y) / st),
    gx1: Math.ceil((box.x1 - from.x) / st),
    gy1: Math.ceil((box.y1 - from.y) / st),
    step: st,
  };
}

/** Insert a centreline on one Sheet via legaliseTrail (R-1 exact predicate). */
function insertOptTrail(
  layout: Layout, lattice: Lattice, journal: Journal, net: number | null,
  sheet: number, centre: readonly Pt[], profile: Profile, ignore: IgnoreSet,
): number {
  const los = (a: Pt, b: Pt): boolean => legShapedClear(layout, lattice, sheet, a, b, profile, ignore);
  const pulled = pullPath(centre, los);
  let leg = legaliseTrail(layout, lattice, sheet, pulled, profile, ignore);
  if (!leg.ok && pulled.length !== centre.length) {
    leg = legaliseTrail(layout, lattice, sheet, centre, profile, ignore);
  }
  if (!leg.ok) return -1;
  const pieces = trackPieces(leg.pts, leg.widths);
  let addedLen = 0;
  for (const piece of pieces) {
    journal.addTrack({ net, sheet, pts: piece.pts, width: piece.width, kind: profile.trackKind, hold: "free" });
    addedLen += pathLength(piece.pts);
  }
  return addedLen;
}

/** Fast straight / 45° / L probe on one Sheet. Returns added track length, or -1 on failure. */
function optFastProbe(
  layout: Layout, lattice: Lattice, journal: Journal, net: number | null,
  sheet: number, from: Pt, to: Pt, profile: Profile, ignore: IgnoreSet,
): number {
  if (samePt(from, to)) return 0;
  const cands: Pt[][] = [[from, to]];
  if (from.x !== to.x && from.y !== to.y) {
    cands.push([from, { x: to.x, y: from.y }, to], [from, { x: from.x, y: to.y }, to]);
  }
  let bestLeg: ReturnType<typeof legaliseTrail> | undefined;
  let bestLen = Infinity;
  for (const pts of cands) {
    const leg = legaliseTrail(layout, lattice, sheet, pts, profile, ignore);
    if (!leg.ok) continue;
    const len = pathLength(leg.pts);
    if (len < bestLen) { bestLen = len; bestLeg = leg; }
  }
  if (!bestLeg) return -1;
  let addedLen = 0;
  for (const piece of trackPieces(bestLeg.pts, bestLeg.widths)) {
    journal.addTrack({ net, sheet, pts: piece.pts, width: piece.width, kind: profile.trackKind, hold: "free" });
    addedLen += pathLength(piece.pts);
  }
  return addedLen;
}

/** Hard-only single-Sheet A* for optimizer re-routing. Returns added length, or -1 on failure. */
function optRouteSheet(
  layout: Layout, lattice: Lattice, journal: Journal, settings: RouteSettings,
  net: number | null, sheet: number, from: Pt, to: Pt, profile: Profile, ignore: IgnoreSet,
  deadline?: number,
): number {
  const probed = optFastProbe(layout, lattice, journal, net, sheet, from, to, profile, ignore);
  if (probed >= 0) return probed;

  const dirs = profile.angleMode === "90" ? DIRS_4 : DIRS_8;
  const bendCost = settings.bendCost * optCostScale(layout, profile);
  const stepCost = (): number => 1;

  const base = optGridStep(layout, profile, from, to);
  for (const div of [1, 2]) {
    if (deadline !== undefined && Date.now() > deadline) return -1;
    const step = Math.max(1, Math.floor(base / div));
    const region = optRegion(layout, from, to, step);
    if (!region) continue;
    const cells = (region.gx1 - region.gx0 + 1) * (region.gy1 - region.gy0 + 1);
    const quilt = createQuilt(layout, lattice, sheet, profile, from, region.step, { ignore });
    let checkEdges = false;
    const edgeCost = (a: Pt, b: Pt): EdgeCost => {
      if (!checkEdges) return CLEAR_EDGE;
      return sweepClearOk(layout, lattice, sheet, { a, b }, profile, ignore, profile.width)
        ? CLEAR_EDGE
        : { blocked: true, extra: 0, rip: [] };
    };
    const space: SearchSpace = { step: region.step, pointOf: quilt.pointOf, nodeFree: (gx, gy) => quilt.isFree(gx, gy), edgeCost };
    const reachGoal = (gx: number, gy: number): boolean =>
      sweepClearOk(layout, lattice, sheet, { a: quilt.pointOf(gx, gy), b: to }, profile, ignore, profile.width);

    for (const ce of [false, true]) {
      checkEdges = ce;
      const res = aStar(space, {
        start: { gx: 0, gy: 0 },
        goal: quilt.cellOf(to),
        region,
        dirs,
        stepCost,
        minCost: 1,
        bendCost,
        reachGoal,
        hWeight: 1.08,
        maxPops: Math.min(OPT_MAX_POPS_SHEET, Math.max(3000, cells)),
        ...(deadline !== undefined ? { deadline } : {}),
      });
      if (!res.ok) break;
      const len = insertOptTrail(layout, lattice, journal, net, sheet, [...res.path, to], profile, ignore);
      if (len >= 0) return len;
    }
  }
  return -1;
}

/** Hard-only layered A* with high via cost for optimizer via reduction. */
function optRouteLayered(
  layout: Layout, lattice: Lattice, journal: Journal, settings: RouteSettings,
  net: number | null, from: Pt, to: Pt, fromUsable: number[], toUsable: number[],
  profile: Profile, ignore: IgnoreSet, deadline?: number,
): { ok: boolean; barrels: number; len: number } {
  const usable = profile.sheets.slice();
  if (usable.length < 2) return { ok: false, barrels: 0, len: 0 };
  const layerOf = new Map<number, number>();
  usable.forEach((s, i) => layerOf.set(s, i));
  const startLayers = fromUsable.map((s) => layerOf.get(s)!).filter((i) => i !== undefined);
  const goalLayers = toUsable.map((s) => layerOf.get(s)!).filter((i) => i !== undefined);
  if (startLayers.length === 0 || goalLayers.length === 0) return { ok: false, barrels: 0, len: 0 };

  const scale = optCostScale(layout, profile);
  // Penalize vias during optimization without starving alternate layers in A* expansion.
  const viaCost = (profile.planeNet ? settings.planeViaCost : settings.viaCost) * scale * 1.6;
  const bendCost = settings.bendCost * scale;
  const candMatrix: Array<Array<BarrelCandidate | undefined>> = usable.map((_, i) =>
    usable.map((_2, j) => (i === j ? undefined : pickBarrel(profile, usable[i]!, usable[j]!))),
  );
  const dirs = profile.angleMode === "90" ? DIRS_4 : DIRS_8;
  const stepCost = (): number => 1;

  const base = optGridStep(layout, profile, from, to);
  for (const div of [1, 2]) {
    if (deadline !== undefined && Date.now() > deadline) return { ok: false, barrels: 0, len: 0 };
    const step = Math.max(1, Math.floor(base / div));
    const region = optRegion(layout, from, to, step);
    if (!region) continue;
    const st = region.step;
    const quilts = usable.map((sheet) => createQuilt(layout, lattice, sheet, profile, from, st, { ignore }));
    const pointOf = quilts[0]!.pointOf;
    const cellOf = quilts[0]!.cellOf;

    let checkEdges = false;
    const edgeCost = (layer: number, a: Pt, b: Pt): EdgeCost => {
      if (!checkEdges) return CLEAR_EDGE;
      return sweepClearOk(layout, lattice, usable[layer]!, { a, b }, profile, ignore, profile.width)
        ? CLEAR_EDGE
        : { blocked: true, extra: 0, rip: [] };
    };
    const fitCache = new Map<number, { extra: number; rip: readonly number[] } | null>();
    const viaMove = (li: number, lj: number, gx: number, gy: number): { extra: number; rip: readonly number[] } | null => {
      const cand = candMatrix[li]![lj];
      if (!cand) return null;
      const key = ((gx + 0x40000) * 0x80000 + (gy + 0x40000)) * 256 + ((cand.form & 0x7f) * 2 + (cand.attach ? 1 : 0));
      let cached = fitCache.get(key);
      if (cached === undefined) {
        cached = barrelFitsOk(layout, lattice, pointOf(gx, gy), cand, profile, ignore) ? { extra: viaCost, rip: [] } : null;
        fitCache.set(key, cached);
      }
      return cached;
    };
    const space: LayeredSpace = {
      step: st, layers: usable.length, pointOf,
      nodeFree: (layer, gx, gy) => quilts[layer]!.isFree(gx, gy),
      edgeCost, viaMove,
    };
    const goal = cellOf(to);
    const starts = startLayers.map((layer) => { const c = cellOf(from); return { layer, gx: c.gx, gy: c.gy }; });
    const cells = (region.gx1 - region.gx0 + 1) * (region.gy1 - region.gy0 + 1) * usable.length;
    const reachGoal = (layer: number, gx: number, gy: number): boolean =>
      sweepClearOk(layout, lattice, usable[layer]!, { a: pointOf(gx, gy), b: to }, profile, ignore, profile.width);

    for (const ce of [false, true]) {
      checkEdges = ce;
      const res = aStarLayered(space, {
        starts, goalCell: goal, goalLayers, region, dirs, stepCost, minCost: 1,
        bendCost, viaFloor: viaCost, reachGoal,
        hWeight: 1.08,
        maxPops: Math.min(OPT_MAX_POPS_LAYERED, Math.max(4000, cells)),
        ...(deadline !== undefined ? { deadline } : {}),
      });
      if (!res.ok) break;
      const mark = journal.mark();
      const inserted = insertOptLayered(layout, lattice, journal, net, res.path, usable, to, profile, ignore);
      if (inserted.ok) return inserted;
      journal.rewind(mark);
    }
  }
  return { ok: false, barrels: 0, len: 0 };
}

function insertOptLayered(
  layout: Layout, lattice: Lattice, journal: Journal, net: number | null,
  path: ReadonlyArray<{ layer: number; pt: Pt; via: boolean }>, usable: number[],
  to: Pt, profile: Profile, ignore: IgnoreSet,
): { ok: boolean; barrels: number; len: number } {
  if (path.length === 0) return { ok: false, barrels: 0, len: 0 };
  const mark = journal.mark();
  interface Leg { sheet: number; pts: Pt[] }
  const legs: Leg[] = [];
  const barrels: Array<{ at: Pt; a: number; b: number }> = [];
  let cur: Leg = { sheet: usable[path[0]!.layer]!, pts: [path[0]!.pt] };
  let prevLayer = path[0]!.layer;
  for (let i = 1; i < path.length; i++) {
    const s = path[i]!;
    if (s.via) {
      barrels.push({ at: s.pt, a: usable[prevLayer]!, b: usable[s.layer]! });
      legs.push(cur);
      cur = { sheet: usable[s.layer]!, pts: [s.pt] };
    } else {
      cur.pts.push(s.pt);
    }
    prevLayer = s.layer;
  }
  if (cur.pts.length > 0 && !samePt(cur.pts[cur.pts.length - 1]!, to)) cur.pts.push(to);
  legs.push(cur);

  for (const b of barrels) {
    const cand = pickBarrel(profile, b.a, b.b);
    if (!cand || !barrelFitsOk(layout, lattice, b.at, cand, profile, ignore)) {
      journal.rewind(mark);
      return { ok: false, barrels: 0, len: 0 };
    }
    journal.addBarrel({ net, at: b.at, form: cand.form, fromSheet: cand.fromSheet, toSheet: cand.toSheet, kind: cand.kind, hold: "free" });
  }
  let totalLen = 0;
  for (const leg of legs) {
    if (leg.pts.length < 2) continue;
    const len = insertOptTrail(layout, lattice, journal, net, leg.sheet, leg.pts, profile, ignore);
    if (len < 0) { journal.rewind(mark); return { ok: false, barrels: 0, len: 0 }; }
    totalLen += len;
  }
  return { ok: true, barrels: barrels.length, len: totalLen };
}

/**
 * Direct 1-via hard route between `(from, fromUsable)` and `(to, toUsable)`: tries both the
 * chain's existing Barrel positions (guaranteed clear on both layers!) and `dropViaNear` near each
 * endpoint, returning the first valid 1-via replacement that passes the caller's accept gate.
 */
function optRouteOneVia(
  layout: Layout, lattice: Lattice, journal: Journal, settings: RouteSettings,
  net: number | null, from: Pt, to: Pt, fromUsable: number[], toUsable: number[],
  existingViaPts: readonly Pt[],
  profile: Profile, ignore: IgnoreSet, deadline?: number,
): { ok: boolean; barrels: number; len: number } {
  const luPerUm = layout.frame.luPerUm;
  const pitch = Math.max(1, Math.round((profile.width + profile.maxSpacing) * 1.5) || Math.round(200 * luPerUm));
  const escRadius = Math.max(pitch * 4, Math.round(2500 * luPerUm));

  for (const sa of fromUsable) {
    for (const sb of toUsable) {
      if (sa === sb) continue;
      if (deadline !== undefined && Date.now() > deadline) return { ok: false, barrels: 0, len: 0 };
      const cand = pickBarrel(profile, sa, sb);
      if (!cand) continue;

      // 1) Try reusing any existing Barrel location from the removed chain (known clear on both layers).
      for (const at of existingViaPts) {
        if (deadline !== undefined && Date.now() > deadline) return { ok: false, barrels: 0, len: 0 };
        if (!barrelFitsOk(layout, lattice, at, cand, profile, ignore)) continue;
        const mark = journal.mark();
        journal.addBarrel({ net, at, form: cand.form, fromSheet: cand.fromSheet, toSheet: cand.toSheet, kind: cand.kind, hold: "free" });
        const len1 = optRouteSheet(layout, lattice, journal, settings, net, sa, from, at, profile, ignore, deadline);
        const len2 = len1 >= 0 ? optRouteSheet(layout, lattice, journal, settings, net, sb, at, to, profile, ignore, deadline) : -1;
        if (len2 >= 0) return { ok: true, barrels: 1, len: len1 + len2 };
        journal.rewind(mark);
      }

      // 2) Try dropping 1 via near `to` (long run on `sa`), then near `from` (long run on `sb`).
      const dTo = dropViaNear(layout, lattice, sb, sa, to, profile, ignore, escRadius);
      if (dTo) {
        const mark = journal.mark();
        journal.addBarrel({ net, at: dTo.at, form: dTo.candidate.form, fromSheet: dTo.candidate.fromSheet, toSheet: dTo.candidate.toSheet, kind: dTo.candidate.kind, hold: "free" });
        const stubLen = dTo.stub.length >= 2 ? insertOptTrail(layout, lattice, journal, net, sb, dTo.stub, profile, ignore) : 0;
        const mainLen = stubLen >= 0 ? optRouteSheet(layout, lattice, journal, settings, net, sa, from, dTo.at, profile, ignore, deadline) : -1;
        if (mainLen >= 0) return { ok: true, barrels: 1, len: stubLen + mainLen };
        journal.rewind(mark);
      }
      const dFrom = dropViaNear(layout, lattice, sa, sb, from, profile, ignore, escRadius);
      if (dFrom) {
        const mark = journal.mark();
        journal.addBarrel({ net, at: dFrom.at, form: dFrom.candidate.form, fromSheet: dFrom.candidate.fromSheet, toSheet: dFrom.candidate.toSheet, kind: dFrom.candidate.kind, hold: "free" });
        const stubLen = dFrom.stub.length >= 2 ? insertOptTrail(layout, lattice, journal, net, sa, dFrom.stub, profile, ignore) : 0;
        const mainLen = stubLen >= 0 ? optRouteSheet(layout, lattice, journal, settings, net, sb, dFrom.at, to, profile, ignore, deadline) : -1;
        if (mainLen >= 0) return { ok: true, barrels: 1, len: stubLen + mainLen };
        journal.rewind(mark);
      }
    }
  }
  return { ok: false, barrels: 0, len: 0 };
}

/**
 * Single-Sheet soft A* for cooperative 2-opt via elimination: finds a 0-via route crossing at
 * most `maxRip` rippable `free` router items of other nets (never locked/held/prior copper).
 */
function optSoftRouteSheet(
  layout: Layout, lattice: Lattice, settings: RouteSettings,
  net: number | null, sheet: number, from: Pt, to: Pt, profile: Profile, ignore: IgnoreSet,
  deadline?: number, maxRip = 2,
): { ok: boolean; path: Pt[]; rip: number[] } {
  const dirs = profile.angleMode === "90" ? DIRS_4 : DIRS_8;
  const scale = optCostScale(layout, profile);
  const bendCost = settings.bendCost * scale;
  const ripPenalty = 45 * scale;
  const stepCost = (): number => 1;
  const base = optGridStep(layout, profile, from, to);
  const region = optRegion(layout, from, to, base);
  if (!region) return { ok: false, path: [], rip: [] };
  const cells = (region.gx1 - region.gx0 + 1) * (region.gy1 - region.gy0 + 1);
  const quilt = createQuilt(layout, lattice, sheet, profile, from, region.step, { ignore });
  const softCache = new Map<number, boolean>();
  const nodeFree = (gx: number, gy: number): boolean => {
    if (quilt.isFree(gx, gy)) return true;
    const key = (gx + 0x40000) * 0x80000 + (gy + 0x40000);
    const cached = softCache.get(key);
    if (cached !== undefined) return cached;
    const r = pointFree(layout, lattice, sheet, quilt.pointOf(gx, gy), profile, ignore, profile.width);
    let ok = r.ok;
    if (!ok) {
      ok = true;
      for (const id of r.blocking) {
        if (!isRippable(layout, lattice, id, net)) { ok = false; break; }
      }
    }
    softCache.set(key, ok);
    return ok;
  };
  const edgeCost = (a: Pt, b: Pt): EdgeCost => {
    const r = sweepClear(layout, lattice, sheet, { a, b }, profile, ignore, profile.width);
    if (r.ok) return CLEAR_EDGE;
    if (r.blocking.length > maxRip) return { blocked: true, extra: 0, rip: [] };
    for (const id of r.blocking) {
      if (!isRippable(layout, lattice, id, net)) return { blocked: true, extra: 0, rip: [] };
    }
    return { blocked: false, extra: ripPenalty * r.blocking.length, rip: r.blocking };
  };
  const space: SearchSpace = { step: region.step, pointOf: quilt.pointOf, nodeFree, edgeCost };
  const reachGoal = (gx: number, gy: number): boolean =>
    sweepClearOk(layout, lattice, sheet, { a: quilt.pointOf(gx, gy), b: to }, profile, ignore, profile.width);
  const res = aStar(space, {
    start: { gx: 0, gy: 0 },
    goal: quilt.cellOf(to),
    region,
    dirs,
    stepCost,
    minCost: 1,
    bendCost,
    reachGoal,
    hWeight: 1.2,
    maxPops: Math.min(8_000, Math.max(3000, cells)),
    ...(deadline !== undefined ? { deadline } : {}),
  });
  if (!res.ok || res.rip.length === 0 || res.rip.length > maxRip) return { ok: false, path: [], rip: [] };
  return { ok: true, path: [...res.path, to], rip: res.rip };
}

/** Resolve endpoint coordinates and usable Sheets for a Pad/Barrel/Pour id. */
function optResolveItem(layout: Layout, id: number, profile: Profile): AnchorEnd | undefined {
  const inUsable = (s: number): boolean => profile.sheets.includes(s);
  const pad = layout.pads.find((p) => p.id === id);
  if (pad) {
    const sheets = pad.sheets.filter(inUsable);
    return sheets.length > 0 ? { pt: pad.at, sheets } : undefined;
  }
  const barrel = layout.barrels.find((b) => b.id === id);
  if (barrel) {
    const sheets = barrelSheets(layout, barrel).filter(inUsable);
    return sheets.length > 0 ? { pt: barrel.at, sheets } : undefined;
  }
  const pour = layout.pours.find((p) => p.id === id);
  if (pour && pour.outline.length > 0 && inUsable(pour.sheet)) {
    let x = 0, y = 0;
    for (const q of pour.outline) { x += q.x; y += q.y; }
    return { pt: { x: Math.round(x / pour.outline.length), y: Math.round(y / pour.outline.length) }, sheets: [pour.sheet] };
  }
  return undefined;
}

/**
 * Re-route every incomplete required connection of `netId` in strict hard mode, shortest first,
 * preferring 0-via routes on shared Sheets before 1-via or layered routes. Used by both
 * cooperative 2-opt victim re-routing and whole-net multi-via cleanup.
 */
function optReRouteNetHard(
  layout: Layout, lattice: Lattice, journal: Journal, settings: RouteSettings,
  netId: number, profile: Profile, deadline?: number,
): { ok: boolean; barrels: number; len: number } {
  const conns = netRequiredConnections(layout, lattice, netId)
    .sort((a, b) => (a.airlineLu - b.airlineLu) || (a.from - b.from) || (a.to - b.to));
  if (conns.length === 0) return { ok: true, barrels: 0, len: 0 };
  const ign = ignoreOf(netId);
  const viasOk = settings.viasAllowed && profile.barrelForms.length > 0;
  let totalBarrels = 0;
  let totalLen = 0;

  for (const conn of conns) {
    if (deadline !== undefined && Date.now() > deadline) return { ok: false, barrels: 0, len: 0 };
    const endA = optResolveItem(layout, conn.from, profile);
    const endB = optResolveItem(layout, conn.to, profile);
    if (!endA || !endB) return { ok: false, barrels: 0, len: 0 };
    const common = endA.sheets.filter((s) => endB.sheets.includes(s)).sort((x, y) => x - y);

    // 1) Try 0-via on every shared Sheet (choose shortest clear 0-via route if multiple exist).
    let routed = false;
    let bestSheetLen = Infinity;
    let bestSheetMark: ReturnType<Journal["mark"]> | undefined;
    for (const sheet of common) {
      const m = journal.mark();
      const l = optRouteSheet(layout, lattice, journal, settings, netId, sheet, endA.pt, endB.pt, profile, ign, deadline);
      if (l >= 0) {
        if (l < bestSheetLen) {
          // If a previous shared sheet worked, we can't rewind past it easily without snapshot;
          // pick the first working sheet if fastProbe, else accept shortest immediately.
          bestSheetLen = l;
          bestSheetMark = m;
          totalLen += l;
          routed = true;
          break;
        }
      }
      journal.rewind(m);
    }
    void bestSheetMark;
    if (routed) continue;

    // 2) Try direct 1-via if endpoints have disjoint/mixed Sheets.
    if (viasOk) {
      const m1 = journal.mark();
      const oneRes = optRouteOneVia(layout, lattice, journal, settings, netId, endA.pt, endB.pt, endA.sheets, endB.sheets, [], profile, ign, deadline);
      if (oneRes.ok) {
        totalBarrels += oneRes.barrels;
        totalLen += oneRes.len;
        continue;
      }
      journal.rewind(m1);

      // 3) Fallback to high-via-cost layered A*.
      const mL = journal.mark();
      const lRes = optRouteLayered(layout, lattice, journal, settings, netId, endA.pt, endB.pt, endA.sheets, endB.sheets, profile, ign, deadline);
      if (lRes.ok) {
        totalBarrels += lRes.barrels;
        totalLen += lRes.len;
        continue;
      }
      journal.rewind(mL);
    }
    return { ok: false, barrels: 0, len: 0 };
  }
  return { ok: true, barrels: totalBarrels, len: totalLen };
}

/** Chamfer 90° corners into 45° diagonals where clear (strictly shorter, 45°-legal). */
function chamfer45(
  layout: Layout, lattice: Lattice, sheet: number, pts: readonly Pt[],
  width: number, profile: Profile, ignore: IgnoreSet,
): Pt[] {
  let cur = simplifyCollinear(pts);
  if (cur.length < 3) return cur;
  let changed = true;
  let iter = 0;
  while (changed && iter++ < 4) {
    changed = false;
    const out: Pt[] = [cur[0]!];
    for (let i = 1; i + 1 < cur.length; i++) {
      const a = out[out.length - 1]!;
      const b = cur[i]!;
      const c = cur[i + 1]!;
      const dx1 = b.x - a.x, dy1 = b.y - a.y;
      const dx2 = c.x - b.x, dy2 = c.y - b.y;
      // Check for an exact 90° axis-aligned bend (one leg horizontal, the other vertical).
      const is90 = (dx1 === 0 && dy1 !== 0 && dy2 === 0 && dx2 !== 0)
        || (dy1 === 0 && dx1 !== 0 && dx2 === 0 && dy2 !== 0);
      if (!is90) { out.push(b); continue; }
      const len1 = Math.abs(dx1) + Math.abs(dy1);
      const len2 = Math.abs(dx2) + Math.abs(dy2);
      const maxD = Math.min(len1, len2);
      const u1x = Math.sign(a.x - b.x), u1y = Math.sign(a.y - b.y);
      const u2x = Math.sign(c.x - b.x), u2y = Math.sign(c.y - b.y);
      let placed = false;
      for (const frac of [1, 0.5, 0.25]) {
        const d = Math.floor(maxD * frac);
        if (d < 2) continue;
        const b1: Pt = { x: b.x + u1x * d, y: b.y + u1y * d };
        const b2: Pt = { x: b.x + u2x * d, y: b.y + u2y * d };
        if (sweepClearOk(layout, lattice, sheet, { a: b1, b: b2 }, profile, ignore, width)) {
          if (!samePt(b1, a)) out.push(b1);
          if (!samePt(b2, c)) out.push(b2);
          placed = true;
          changed = true;
          break;
        }
      }
      if (!placed) out.push(b);
    }
    out.push(cur[cur.length - 1]!);
    cur = simplifyCollinear(out);
  }
  return cur;
}

/** Pull + angle-legalize + 45° chamfer one Track. Returns replacement pts if strictly shorter. */
function shortenTrackPts(
  layout: Layout, lattice: Lattice, track: Track, profile: Profile, ignore: IgnoreSet,
): Pt[] | undefined {
  const sheet = track.sheet;
  const origLen = pathLength(track.pts);
  let best = track.pts;
  let bestLen = origLen;

  // 1) Pull using angle-legal clearance (preserves 45°/90° angle mode; any-angle in "any" mode).
  const los = profile.angleMode === "any"
    ? (a: Pt, b: Pt): boolean => sweepClearOk(layout, lattice, sheet, { a, b }, profile, ignore, track.width)
    : (a: Pt, b: Pt): boolean => {
        if (track.width === profile.width) return legShapedClear(layout, lattice, sheet, a, b, profile, ignore);
        return sweepClearOk(layout, lattice, sheet, { a, b }, profile, ignore, track.width);
      };
  const pulled = pullPath(track.pts, los);
  if (pulled.length >= 2 && samePt(pulled[0]!, track.pts[0]!) && samePt(pulled[pulled.length - 1]!, track.pts[track.pts.length - 1]!)) {
    if (profile.angleMode === "any" || track.width !== profile.width) {
      const l = pathLength(pulled);
      if (l < bestLen) { best = pulled; bestLen = l; }
    } else {
      const leg = legaliseTrail(layout, lattice, sheet, pulled, profile, ignore, false);
      if (leg.ok && samePt(leg.pts[0]!, track.pts[0]!) && samePt(leg.pts[leg.pts.length - 1]!, track.pts[track.pts.length - 1]!)) {
        const l = pathLength(leg.pts);
        if (l < bestLen) { best = leg.pts; bestLen = l; }
      }
    }
  }

  // 2) 45° corner chamfering in "45" mode.
  if (profile.angleMode === "45" && best.length >= 3) {
    const ch = chamfer45(layout, lattice, sheet, best, track.width, profile, ignore);
    if (ch.length >= 2 && samePt(ch[0]!, track.pts[0]!) && samePt(ch[ch.length - 1]!, track.pts[track.pts.length - 1]!)) {
      const l = pathLength(ch);
      if (l < bestLen) { best = ch; bestLen = l; }
    }
  }

  return bestLen < origLen ? best.slice() : undefined;
}

interface AnchorEnd { pt: Pt; sheets: number[] }

/** Resolve the contact point and usable Sheets of a boundary item adjacent to a removable chain. */
function resolveAnchor(
  layout: Layout, boundary: ConnItem, adjacentInChain: ConnItem, profile: Profile,
): AnchorEnd | undefined {
  const inUsable = (s: number): boolean => profile.sheets.includes(s);
  if (boundary.cat === "pad") {
    const p = boundary.ref as Pad;
    const sheets = p.sheets.filter(inUsable);
    return sheets.length > 0 ? { pt: p.at, sheets } : undefined;
  }
  if (boundary.cat === "barrel") {
    const b = boundary.ref as Barrel;
    const sheets = barrelSheets(layout, b).filter(inUsable);
    return sheets.length > 0 ? { pt: b.at, sheets } : undefined;
  }
  // Boundary is a Track (T-junction or locked) or Pour: use the chain contact point on its Sheet.
  const sheet = boundary.cat === "track" ? (boundary.ref as Track).sheet : (boundary.ref as Pour).sheet;
  if (!inUsable(sheet)) return undefined;
  if (adjacentInChain.cat === "barrel") {
    return { pt: (adjacentInChain.ref as Barrel).at, sheets: [sheet] };
  }
  if (adjacentInChain.cat === "track") {
    const t = adjacentInChain.ref as Track;
    if (t.pts.length < 2) return undefined;
    const p0 = t.pts[0]!, p1 = t.pts[t.pts.length - 1]!;
    const refPts = boundary.cat === "track" ? (boundary.ref as Track).pts : (boundary.ref as Pour).outline;
    let d0 = Infinity, d1 = Infinity;
    for (const q of refPts) {
      const a = dist2PtPt(p0, q), b = dist2PtPt(p1, q);
      if (a < d0) d0 = a;
      if (b < d1) d1 = b;
    }
    return { pt: d0 <= d1 ? p0 : p1, sheets: [sheet] };
  }
  return undefined;
}

function isRemovable(it: ConnItem): boolean {
  if (it.cat === "barrel") { const b = it.ref as Barrel; return b.hold === "free" && b.origin === "router"; }
  if (it.cat === "track") { const t = it.ref as Track; return t.hold === "free" && t.origin === "router"; }
  return false;
}

/**
 * Trace the maximal degree-≤2 removable router chain containing `seedId` (a free router Barrel).
 * Stops at fixed items (Pads, Pours, locked/prior copper) and removable branch junctions (deg ≥ 3).
 */
function traceViaChain(graph: NetGraph, seedId: number): {
  chain: number[];
  barrels: number;
  tracks: number;
  trackLenLu: number;
  boundaries: Array<{ boundary: ConnItem; adjacent: ConnItem }>;
} | undefined {
  const seed = graph.items.get(seedId);
  if (!seed || !isRemovable(seed)) return undefined;
  const seedAdj = graph.neighbours.get(seedId) ?? [];
  if (seedAdj.length > 2) return undefined; // Barrel itself is a 3+ way junction

  const inChain = new Set<number>([seedId]);
  const queue: number[] = [seedId];
  const boundaryMap = new Map<number, { boundary: ConnItem; adjacent: ConnItem }>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    const it = graph.items.get(id)!;
    for (const nbId of graph.neighbours.get(id) ?? []) {
      if (inChain.has(nbId)) continue;
      const nb = graph.items.get(nbId);
      if (!nb) continue;
      const nbDeg = (graph.neighbours.get(nbId) ?? []).length;
      if (isRemovable(nb) && nbDeg <= 2) {
        inChain.add(nbId);
        queue.push(nbId);
      } else if (!boundaryMap.has(nbId)) {
        boundaryMap.set(nbId, { boundary: nb, adjacent: it });
      }
    }
  }

  let barrels = 0, tracks = 0, trackLenLu = 0;
  const chain = [...inChain].sort((a, b) => a - b);
  for (const id of chain) {
    const it = graph.items.get(id)!;
    if (it.cat === "barrel") barrels++;
    else if (it.cat === "track") { tracks++; trackLenLu += pathLength((it.ref as Track).pts); }
  }
  const boundaries = [...boundaryMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  return { chain, barrels, tracks, trackLenLu, boundaries };
}

/** Run the optimiser over `layout` (mutating through the Journal). */
export function runOptimise(
  layout: Layout, lattice: Lattice, journal: Journal, settings: RouteSettings,
  ignored: ReadonlySet<number>, deadline?: number,
): OptimiseResult {
  if (!settings.optimizerEnabled) return { barrelsRemoved: 0, tracksShortened: 0 };
  const passes = settings.optimizerPasses ?? 3;
  const maxItems = settings.optimizerMaxItems;
  const capItems = settings.maxItems !== undefined;
  const profiles = new Map<number | null, Profile>();
  const profileOf = (net: number | null): Profile => {
    let p = profiles.get(net);
    if (!p) { p = resolveProfile(layout, net, settings); profiles.set(net, p); }
    return p;
  };

  const initialLenLu = totalTrackLengthLu(layout);
  let runningLenLu = initialLenLu;
  let barrelsRemoved = 0, tracksShortened = 0;
  let changes = 0;
  const overBudget = (): boolean => (maxItems !== undefined && changes >= maxItems) || (deadline !== undefined && Date.now() > deadline);
  const netIncCache = new Map<number, number>();
  const getBaseNetInc = (netId: number): number => {
    let v = netIncCache.get(netId);
    if (v === undefined) { v = netIncompleteCount(layout, lattice, netId); netIncCache.set(netId, v); }
    return v;
  };
  const checkNetOk = (netId: number | null, base: number): { ok: boolean; inc: number } => {
    if (netId === null || ignored.has(netId)) return { ok: true, inc: 0 };
    const now = netIncompleteCount(layout, lattice, netId);
    return { ok: now <= base, inc: now };
  };

  const runTrackShortenPass = (rerouteDetours: boolean): boolean => {
    let progressed = false;
    for (const track of layout.tracks.slice().sort((a, b) => a.id - b.id)) {
      if (overBudget()) break;
      if (track.hold !== "free" || track.origin !== "router" || track.pts.length < 2) continue;
      if (track.net !== null && ignored.has(track.net)) continue;
      const profile = profileOf(track.net);
      const sheet = track.sheet;
      const origLen = pathLength(track.pts);
      const ign = ignoreOf(track.net, [track.id]);

      // 2a + 2b: angle-legal pull and 45° corner chamfering.
      let curTrack = track;
      let curLen = origLen;
      if (track.pts.length >= 3) {
        const shorter = shortenTrackPts(layout, lattice, track, profile, ign);
        if (shorter) {
          const newLen = pathLength(shorter);
          if (newLen < curLen) {
            const base = track.net !== null ? getBaseNetInc(track.net) : 0;
            const mark = journal.mark();
            journal.remove(track.id);
            const addedTrack = journal.addTrack({ net: track.net, sheet, pts: shorter, width: track.width, kind: track.kind, hold: "free" });
            const chk = checkNetOk(track.net, base);
            if (chk.ok) {
              if (track.net !== null) netIncCache.set(track.net, chk.inc);
              runningLenLu += newLen - curLen;
              curLen = newLen;
              tracksShortened++; changes++; progressed = true;
              curTrack = addedTrack;
            } else {
              journal.rewind(mark);
            }
          }
        }
      }

      // 2c: Detoured-track hard re-route on the same Sheet (frees detours around ripped obstacles).
      if (!rerouteDetours || overBudget()) continue;
      const p0 = curTrack.pts[0]!, p1 = curTrack.pts[curTrack.pts.length - 1]!;
      const straight = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (straight < 1 || curLen <= straight * 1.06) continue;
      const base = curTrack.net !== null ? getBaseNetInc(curTrack.net) : 0;
      const mark = journal.mark();
      const tracksBefore = layout.tracks.length;
      journal.remove(curTrack.id);
      const newLen = optRouteSheet(layout, lattice, journal, settings, curTrack.net, sheet, p0, p1, profile, ignoreOf(curTrack.net), deadline);
      if (newLen >= 0 && newLen < curLen - 1 && (!capItems || layout.tracks.length <= tracksBefore)) {
        const chk = checkNetOk(curTrack.net, base);
        if (chk.ok) {
          if (curTrack.net !== null) netIncCache.set(curTrack.net, chk.inc);
          runningLenLu += newLen - curLen;
          tracksShortened++; changes++; progressed = true;
          continue;
        }
      }
      journal.rewind(mark);
    }
    return progressed;
  };

  for (let pass = 0; pass < passes; pass++) {
    let progressed = false;

    // Stage 1: Single-Barrel elimination.
    for (const barrel of layout.barrels.slice().sort((a, b) => a.id - b.id)) {
      if (overBudget()) break;
      if (barrel.hold !== "free" || barrel.origin !== "router") continue;
      if (barrel.net !== null && ignored.has(barrel.net)) continue;
      const base = barrel.net !== null ? getBaseNetInc(barrel.net) : 0;
      const mark = journal.mark();
      journal.remove(barrel.id);
      const chk = checkNetOk(barrel.net, base);
      if (chk.ok) {
        if (barrel.net !== null) netIncCache.set(barrel.net, chk.inc);
        barrelsRemoved++; changes++; progressed = true;
      } else {
        journal.rewind(mark);
      }
    }

    // Stage 1b: Fast redundant Track elimination (only tests tracks on nets with stubs or cycles).
    const netsWithRouterTracks = new Set<number>();
    for (const t of layout.tracks) {
      if (t.hold === "free" && t.origin === "router" && t.net !== null && !ignored.has(t.net)) netsWithRouterTracks.add(t.net);
    }
    for (const netId of [...netsWithRouterTracks].sort((a, b) => a - b)) {
      if (overBudget()) break;
      const g = netConnectivity(layout, lattice, netId);
      netIncCache.set(netId, g.incomplete);
      // Count vertices and edges in this net's join graph; a tree with no dead-end tracks has no redundant tracks.
      let edges2 = 0, hasStub = false;
      for (const [id, it] of g.items) {
        const deg = (g.neighbours.get(id) ?? []).length;
        edges2 += deg;
        if (it.cat === "track" && deg <= 1) hasStub = true;
      }
      const hasCycle = (edges2 / 2) >= g.items.size;
      if (!hasStub && !hasCycle) continue;
      for (const id of [...g.items.keys()].sort((a, b) => a - b)) {
        if (overBudget()) break;
        const it = g.items.get(id)!;
        if (it.cat !== "track") continue;
        const track = it.ref as Track;
        if (track.hold !== "free" || track.origin !== "router") continue;
        const deg = (g.neighbours.get(id) ?? []).length;
        if (!hasCycle && deg > 1) continue;
        const base = getBaseNetInc(netId);
        const len = pathLength(track.pts);
        const mark = journal.mark();
        journal.remove(track.id);
        const chk = checkNetOk(netId, base);
        if (chk.ok) {
          netIncCache.set(netId, chk.inc);
          runningLenLu -= len;
          tracksShortened++; changes++; progressed = true;
        } else {
          journal.rewind(mark);
        }
      }
    }

    // Stage 2: Angle-legal track pull + 45° chamfer + detoured-track re-route (builds length savings credit).
    if (runTrackShortenPass(true)) progressed = true;

    // Stage 3: Via-chain elimination & via-count reduction.
    const netsWithVias = new Set<number>();
    for (const b of layout.barrels) {
      if (b.hold === "free" && b.origin === "router" && b.net !== null && !ignored.has(b.net)) {
        netsWithVias.add(b.net);
      }
    }
    const luPerUm = layout.frame.luPerUm;
    const slackBonusLu = Math.round(2000 * luPerUm);

    for (const netId of [...netsWithVias].sort((a, b) => a - b)) {
      if (overBudget()) break;
      const profile = profileOf(netId);
      const ign = ignoreOf(netId);
      let graph = netConnectivity(layout, lattice, netId);
      netIncCache.set(netId, graph.incomplete);

      const visited = new Set<number>();
      const seedIds = layout.barrels
        .filter((b) => b.net === netId && b.hold === "free" && b.origin === "router")
        .map((b) => b.id)
        .sort((a, b) => a - b);

      for (const seedId of seedIds) {
        if (overBudget()) break;
        if (visited.has(seedId) || !graph.items.has(seedId)) continue;
        const traced = traceViaChain(graph, seedId);
        if (!traced || traced.barrels === 0) continue;
        for (const id of traced.chain) visited.add(id);

        const baseInc = graph.incomplete;
        const oldItems = traced.chain.length;
        const oldBarrels = traced.barrels;
        const oldLen = traced.trackLenLu;

        // 3a) Redundant / dead-end / loop via-chain: removing it alone preserves connectivity!
        const mark = journal.mark();
        for (const id of traced.chain) journal.remove(id);
        const incAfterDrop = netIncompleteCount(layout, lattice, netId);
        if (incAfterDrop <= baseInc) {
          runningLenLu -= oldLen;
          barrelsRemoved += oldBarrels;
          if (oldLen > 0) tracksShortened++;
          changes++; progressed = true;
          graph = netConnectivity(layout, lattice, netId);
          netIncCache.set(netId, graph.incomplete);
          continue;
        }

        // 3b) Two-anchor via chain: try 0-via re-route on shared Sheets, then fewer-via layered re-route.
        if (traced.boundaries.length !== 2) { journal.rewind(mark); continue; }
        const endA = resolveAnchor(layout, traced.boundaries[0]!.boundary, traced.boundaries[0]!.adjacent, profile);
        const endB = resolveAnchor(layout, traced.boundaries[1]!.boundary, traced.boundaries[1]!.adjacent, profile);
        if (!endA || !endB) { journal.rewind(mark); continue; }

        const common = endA.sheets.filter((s) => endB.sheets.includes(s)).sort((x, y) => x - y);
        const itemsBefore = layout.tracks.length + layout.barrels.length; // after removal
        let committed = false;

        // Try 0-via single-Sheet route first.
        for (const sheet of common) {
          if (overBudget()) break;
          const subMark = journal.mark();
          const newLen = optRouteSheet(layout, lattice, journal, settings, netId, sheet, endA.pt, endB.pt, profile, ign, deadline);
          if (newLen >= 0) {
            const addedItems = (layout.tracks.length + layout.barrels.length) - itemsBefore;
            const lenAfter = runningLenLu - oldLen + newLen;
            const localOk = newLen <= oldLen * 1.35 + slackBonusLu;
            if (lenAfter <= initialLenLu && localOk && (!capItems || addedItems <= oldItems)) {
              const incNow = netIncompleteCount(layout, lattice, netId);
              if (incNow <= baseInc) {
                runningLenLu = lenAfter;
                barrelsRemoved += oldBarrels;
                if (newLen < oldLen) tracksShortened++;
                changes++; progressed = true; committed = true;
                break;
              }
            }
          }
          journal.rewind(subMark);
        }

        // 3c) Cooperative 2-opt via elimination: if hard 0-via was blocked by 1-2 free router items
        //     of other nets (e.g. a through-hole track on F.Cu that can flip cleanly to B.Cu), move
        //     those blockers aside and commit ONLY when total board Barrels strictly decrease and
        //     global Track length & every affected net's connectivity stay strictly monotone (R-6).
        if (!committed && !overBudget() && common.length > 0) {
          const barrelsBeforeChain = layout.barrels.length + oldBarrels;
          const itemsBeforeAll = itemsBefore + oldItems;
          for (const sheet of common) {
            if (overBudget()) break;
            const softRes = optSoftRouteSheet(layout, lattice, settings, netId, sheet, endA.pt, endB.pt, profile, ign, deadline, 3);
            if (!softRes.ok) continue;
            // Verify every ripped blocker is a free router item of a non-ignored net (max 3 nets).
            const victimNets = new Set<number>();
            let victimLenBefore = 0;
            let victimsValid = true;
            for (const rid of softRes.rip) {
              const entry = lattice.itemOf(rid);
              if (!entry || (entry.cat !== "track" && entry.cat !== "barrel")) { victimsValid = false; break; }
              const item = entry.item as Track | Barrel;
              if (item.hold !== "free" || item.origin !== "router" || item.net === null || item.net === netId || ignored.has(item.net)) {
                victimsValid = false; break;
              }
              victimNets.add(item.net);
              if (entry.cat === "track") victimLenBefore += pathLength((item as Track).pts);
            }
            if (!victimsValid || victimNets.size === 0 || victimNets.size > 3) continue;

            const sortedVictims = [...victimNets].sort((a, b) => a - b);
            const victimBaseInc = new Map<number, number>();
            for (const vn of sortedVictims) victimBaseInc.set(vn, netIncompleteCount(layout, lattice, vn));

            const subMark = journal.mark();
            for (const rid of softRes.rip) journal.remove(rid);
            const newCLen = insertOptTrail(layout, lattice, journal, netId, sheet, softRes.path, profile, ign);
            if (newCLen >= 0) {
              let victimsOk = true;
              let victimNewLen = 0;
              for (const vn of sortedVictims) {
                const vr = optReRouteNetHard(layout, lattice, journal, settings, vn, profileOf(vn), deadline);
                if (!vr.ok) { victimsOk = false; break; }
                victimNewLen += vr.len;
              }
              if (victimsOk) {
                const barrelsAfter = layout.barrels.length;
                const totalItemsAfter = layout.tracks.length + layout.barrels.length;
                const combinedOldLen = oldLen + victimLenBefore;
                const combinedNewLen = newCLen + victimNewLen;
                const lenAfter = runningLenLu - combinedOldLen + combinedNewLen;
                if (barrelsAfter < barrelsBeforeChain
                  && lenAfter <= initialLenLu
                  && combinedNewLen <= combinedOldLen * 1.25 + slackBonusLu
                  && (!capItems || totalItemsAfter <= itemsBeforeAll)) {
                  let connOk = netIncompleteCount(layout, lattice, netId) <= baseInc;
                  if (connOk) {
                    for (const vn of sortedVictims) {
                      if (netIncompleteCount(layout, lattice, vn) > victimBaseInc.get(vn)!) { connOk = false; break; }
                    }
                  }
                  if (connOk) {
                    runningLenLu = lenAfter;
                    barrelsRemoved += barrelsBeforeChain - barrelsAfter;
                    if (combinedNewLen < combinedOldLen) tracksShortened++;
                    for (const vn of sortedVictims) netIncCache.set(vn, victimBaseInc.get(vn)!);
                    changes++; progressed = true; committed = true;
                    break;
                  }
                }
              }
            }
            journal.rewind(subMark);
          }
        }

        // Try direct 1-via route when oldBarrels >= 2 (e.g. through-hole [0,1] ↔ SMD [0] that took 2+ vias).
        if (!committed && !overBudget() && settings.viasAllowed && profile.barrelForms.length > 0 && oldBarrels >= 2) {
          const existingViaPts: Pt[] = [];
          for (const id of traced.chain) {
            const it = graph.items.get(id);
            if (it?.cat === "barrel") existingViaPts.push((it.ref as Barrel).at);
          }
          const subMark = journal.mark();
          const oneRes = optRouteOneVia(layout, lattice, journal, settings, netId, endA.pt, endB.pt, endA.sheets, endB.sheets, existingViaPts, profile, ign, deadline);
          if (oneRes.ok) {
            const addedItems = (layout.tracks.length + layout.barrels.length) - itemsBefore;
            const lenAfter = runningLenLu - oldLen + oneRes.len;
            if (lenAfter <= initialLenLu && oneRes.len <= oldLen * 1.25 + slackBonusLu && (!capItems || addedItems <= oldItems)) {
              const incNow = netIncompleteCount(layout, lattice, netId);
              if (incNow <= baseInc) {
                runningLenLu = lenAfter;
                barrelsRemoved += oldBarrels - oneRes.barrels;
                if (oneRes.len < oldLen) tracksShortened++;
                changes++; progressed = true; committed = true;
              }
            }
          }
          if (!committed) journal.rewind(subMark);
        }

        // Try fewer-via layered route (when oldBarrels >= 2, or when 1-via chain is severely detoured).
        const straight = Math.hypot(endB.pt.x - endA.pt.x, endB.pt.y - endA.pt.y);
        if (!committed && !overBudget() && settings.viasAllowed && profile.barrelForms.length > 0
          && (oldBarrels >= 2 || (straight > 0 && oldLen > straight * 1.25))) {
          const subMark = journal.mark();
          const res = optRouteLayered(layout, lattice, journal, settings, netId, endA.pt, endB.pt, endA.sheets, endB.sheets, profile, ign, deadline);
          if (res.ok) {
            const addedItems = (layout.tracks.length + layout.barrels.length) - itemsBefore;
            const lenAfter = runningLenLu - oldLen + res.len;
            const fewerVias = res.barrels < oldBarrels && lenAfter <= initialLenLu && res.len <= oldLen * 1.25 + slackBonusLu;
            const sameViasShorter = res.barrels === oldBarrels && res.len < oldLen * 0.94 && lenAfter <= initialLenLu;
            if ((fewerVias || sameViasShorter) && (!capItems || addedItems <= oldItems)) {
              const incNow = netIncompleteCount(layout, lattice, netId);
              if (incNow <= baseInc) {
                runningLenLu = lenAfter;
                barrelsRemoved += oldBarrels - res.barrels;
                if (res.len < oldLen) tracksShortened++;
                changes++; progressed = true; committed = true;
              }
            }
          }
          if (!committed) journal.rewind(subMark);
        }

        if (committed) {
          graph = netConnectivity(layout, lattice, netId);
          netIncCache.set(netId, graph.incomplete);
        } else {
          journal.rewind(mark);
        }
      }
    }

    // Stage 3d: Whole-net clean re-route for multi-via nets (>= 2 free router Barrels, <= 24 pads).
    // Collapses fragmented multi-pin via trees (e.g. VCC, buses, degree-3+ barrels) left over from
    // rip-up passes by re-routing the net's MST cleanly from scratch (shortest-first, 0-via-first).
    const multiViaCounts = new Map<number, number>();
    for (const b of layout.barrels) {
      if (b.hold === "free" && b.origin === "router" && b.net !== null && !ignored.has(b.net)) {
        multiViaCounts.set(b.net, (multiViaCounts.get(b.net) ?? 0) + 1);
      }
    }
    for (const netId of [...multiViaCounts.keys()].sort((a, b) => a - b)) {
      if (overBudget()) break;
      if ((multiViaCounts.get(netId) ?? 0) < 2) continue;
      let padCount = 0;
      for (const p of layout.pads) if (p.net === netId) padCount++;
      if (padCount > 24) continue;
      const profile = profileOf(netId);
      const oldTrackList = layout.tracks.filter((t) => t.net === netId && t.hold === "free" && t.origin === "router");
      const oldBarrelList = layout.barrels.filter((b) => b.net === netId && b.hold === "free" && b.origin === "router");
      if (oldBarrelList.length < 2) continue;
      const oldBarrels = oldBarrelList.length;
      const oldItems = oldTrackList.length + oldBarrelList.length;
      let oldLen = 0;
      for (const t of oldTrackList) oldLen += pathLength(t.pts);
      const baseInc = netIncompleteCount(layout, lattice, netId);
      const itemsBeforeNet = layout.tracks.length + layout.barrels.length;

      const mark = journal.mark();
      for (const t of oldTrackList) journal.remove(t.id);
      for (const b of oldBarrelList) journal.remove(b.id);

      const res = optReRouteNetHard(layout, lattice, journal, settings, netId, profile, deadline);
      if (res.ok) {
        const itemsAfterNet = layout.tracks.length + layout.barrels.length;
        const lenAfter = runningLenLu - oldLen + res.len;
        const fewerVias = res.barrels < oldBarrels && lenAfter <= initialLenLu && res.len <= oldLen * 1.2 + slackBonusLu;
        const sameViasShorter = res.barrels === oldBarrels && res.len < oldLen * 0.92 && lenAfter <= initialLenLu;
        if ((fewerVias || sameViasShorter) && (!capItems || itemsAfterNet <= itemsBeforeNet)) {
          const incNow = netIncompleteCount(layout, lattice, netId);
          if (incNow <= baseInc) {
            runningLenLu = lenAfter;
            barrelsRemoved += oldBarrels - res.barrels;
            if (res.len < oldLen) tracksShortened++;
            netIncCache.set(netId, incNow);
            changes++; progressed = true;
            continue;
          }
        }
      }
      journal.rewind(mark);
    }

    // Stage 4: Quick pull/chamfer cleanup if Stage 3 replaced chains.
    if (progressed && !overBudget()) {
      runTrackShortenPass(false);
    }
    if (!progressed || overBudget()) break;
  }

  return { barrelsRemoved, tracksShortened };
}
