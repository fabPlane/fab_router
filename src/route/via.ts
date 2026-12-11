/**
 * Via selection and Barrel dropping (docs/DESIGN.md §6; spec/rules/vias.md V-06, V-10). A Barrel
 * candidate joins two Sheets only when its PadForm's span covers both (blind / buried candidates
 * used only when their span matches exactly or no through candidate fits, V-06). `dropViaNear`
 * finds the first clear point on a ring around a target where a spanning Barrel fits — the shared
 * primitive of fanout (SMD escape) and plane-net completion (a Barrel spanning a plane Sheet joins
 * the plane's Pour, K-04/K-07). Deterministic: candidates in via-rule order, offsets in a fixed
 * ring order.
 *
 * Public surface: pickBarrel, spanCovers, dropViaNear, ViaDrop.
 */
import type { Layout, Pt } from "../../spec/types/layout.ts";
import type { Lattice } from "../lattice/index.ts";
import { barrelFits, barrelFitsOk, sweepClear, sweepClearOk, type IgnoreSet } from "./clear.ts";
import type { BarrelCandidate, Profile } from "./profile.ts";
import { isRippable } from "./ripup.ts";

/** Does the candidate's span cover both Sheet ids? */
export function spanCovers(cand: BarrelCandidate, a: number, b: number): boolean {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return cand.fromSheet <= lo && cand.toSheet >= hi;
}

/**
 * The first Barrel candidate that spans Sheets `a`..`b`, preferring the tightest span (a candidate
 * whose span equals the needed range comes before a wider one), otherwise via-rule order (V-06).
 */
export function pickBarrel(profile: Profile, a: number, b: number): BarrelCandidate | undefined {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  let exact: BarrelCandidate | undefined;
  let wider: BarrelCandidate | undefined;
  for (const c of profile.barrelForms) {
    if (!spanCovers(c, lo, hi)) continue;
    if (c.fromSheet === lo && c.toSheet === hi) { if (!exact) exact = c; }
    else if (!wider) wider = c;
  }
  return exact ?? wider;
}

export interface ViaDrop { at: Pt; candidate: BarrelCandidate; stub: Pt[]; sheet: number }

/** All spanning Barrel candidates for `a`..`b`, exact-span first then wider, preserving rule order. */
function spanningBarrels(profile: Profile, a: number, b: number): BarrelCandidate[] {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  const exact: BarrelCandidate[] = [];
  const wider: BarrelCandidate[] = [];
  for (const c of profile.barrelForms) {
    if (!spanCovers(c, lo, hi)) continue;
    if (c.fromSheet === lo && c.toSheet === hi) exact.push(c);
    else wider.push(c);
  }
  return [...exact, ...wider];
}

/**
 * Find a clear place to drop a Barrel joining `sheet` to `otherSheet`, near `target`, reachable
 * from `target` on `sheet` by a clear stub. Tries the target itself, then a ring of offsets at
 * growing radius (axis and diagonal directions). Returns the placement and the stub polyline, or
 * `undefined` when nothing fits within the ring.
 */
export function dropViaNear(
  layout: Layout, lattice: Lattice, sheet: number, otherSheet: number, target: Pt,
  profile: Profile, ignore: IgnoreSet, maxRadius: number,
): ViaDrop | undefined {
  const cands = spanningBarrels(profile, sheet, otherSheet);
  if (cands.length === 0) return undefined;
  const los = (a: Pt, b: Pt): boolean => sweepClearOk(layout, lattice, sheet, { a, b }, profile, ignore, profile.width);
  const stubTo = (at: Pt): Pt[] | undefined => {
    if (at.x === target.x && at.y === target.y) return [target];
    if (los(target, at)) return [target, at];
    const dx = at.x - target.x, dy = at.y - target.y;
    // Try 45° dogleg corners first when allowed (lets fine-pitch pads exit straight then fan out).
    if (profile.angleMode !== "90" && dx !== 0 && dy !== 0) {
      const adx = Math.abs(dx), ady = Math.abs(dy);
      if (adx !== ady) {
        const m = Math.min(adx, ady), sx = Math.sign(dx), sy = Math.sign(dy);
        const d1 = { x: target.x + sx * m, y: target.y + sy * m };
        if (los(target, d1) && los(d1, at)) return [target, d1, at];
        const d2 = adx > ady ? { x: at.x - sx * m, y: target.y } : { x: target.x, y: at.y - sy * m };
        if (los(target, d2) && los(d2, at)) return [target, d2, at];
      }
    }
    // Straight / 45° stub blocked: try the two 90° L-corners.
    const c1 = { x: at.x, y: target.y }, c2 = { x: target.x, y: at.y };
    if (los(target, c1) && los(c1, at)) return [target, c1, at];
    if (los(target, c2) && los(c2, at)) return [target, c2, at];
    return undefined;
  };
  const tryAt = (at: Pt): ViaDrop | undefined => {
    let fitCand: BarrelCandidate | undefined;
    for (const c of cands) {
      if (barrelFitsOk(layout, lattice, at, c, profile, ignore)) { fitCand = c; break; }
    }
    if (!fitCand) return undefined;
    const stub = stubTo(at);
    return stub ? { at, candidate: fitCand, stub, sheet } : undefined;
  };
  const first = tryAt(target);
  if (first) return first;
  // Ring search: grow the radius in fine steps, sixteen directions, in a fixed order.
  const dirs: Array<[number, number]> = [];
  for (let k = 0; k < 16; k++) { const a = (k * Math.PI) / 8; dirs.push([Math.cos(a), Math.sin(a)]); }
  const base = Math.max(1, Math.round((profile.width + profile.maxSpacing) / 2));
  for (let step = 1; step * base <= maxRadius; step++) {
    const r = step * base;
    for (const [dx, dy] of dirs) {
      const at = { x: Math.round(target.x + dx * r), y: Math.round(target.y + dy * r) };
      const hit = tryAt(at);
      if (hit) return hit;
    }
  }
  return undefined;
}

export interface SoftViaDrop extends ViaDrop { rip: number[] }

/**
 * Soft variant of `dropViaNear` for rip-up passes: finds the nearest escape Barrel + straight/L
 * stub around `target` whose ONLY blockers are rippable `free` other-net items. Bounded to 8
 * rings × 8 directions so it stays under a couple milliseconds.
 */
export function dropViaNearSoft(
  layout: Layout, lattice: Lattice, sheet: number, otherSheet: number, target: Pt,
  net: number | null, profile: Profile, ignore: IgnoreSet, maxRadius: number, maxRip = 4,
): SoftViaDrop | undefined {
  const cands = spanningBarrels(profile, sheet, otherSheet);
  if (cands.length === 0) return undefined;

  const checkSegRip = (a: Pt, b: Pt, acc: Set<number>): boolean => {
    const r = sweepClear(layout, lattice, sheet, { a, b }, profile, ignore, profile.width);
    if (r.ok) return true;
    for (const id of r.blocking) {
      if (!isRippable(layout, lattice, id, net)) return false;
      acc.add(id);
      if (acc.size > maxRip) return false;
    }
    return true;
  };

  const tryAt = (at: Pt): SoftViaDrop | undefined => {
    for (const c of cands) {
      const br = barrelFits(layout, lattice, at, c, profile, ignore);
      const rip = new Set<number>();
      if (!br.ok) {
        let ok = true;
        for (const id of br.blocking) {
          if (!isRippable(layout, lattice, id, net)) { ok = false; break; }
          rip.add(id);
          if (rip.size > maxRip) { ok = false; break; }
        }
        if (!ok) continue;
      }
      if (at.x === target.x && at.y === target.y) {
        return { at, candidate: c, stub: [target], sheet, rip: [...rip] };
      }
      // Try straight stub first, then 45° / L corner.
      const r1 = new Set(rip);
      if (checkSegRip(target, at, r1)) return { at, candidate: c, stub: [target, at], sheet, rip: [...r1] };
      const dx = at.x - target.x, dy = at.y - target.y;
      if (dx !== 0 && dy !== 0) {
        const c1 = { x: at.x, y: target.y };
        const r2 = new Set(rip);
        if (checkSegRip(target, c1, r2) && checkSegRip(c1, at, r2)) return { at, candidate: c, stub: [target, c1, at], sheet, rip: [...r2] };
        const c2 = { x: target.x, y: at.y };
        const r3 = new Set(rip);
        if (checkSegRip(target, c2, r3) && checkSegRip(c2, at, r3)) return { at, candidate: c, stub: [target, c2, at], sheet, rip: [...r3] };
      }
    }
    return undefined;
  };

  const first = tryAt(target);
  if (first) return first;
  const dirs: Array<[number, number]> = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
    [Math.SQRT1_2, Math.SQRT1_2], [-Math.SQRT1_2, Math.SQRT1_2],
    [-Math.SQRT1_2, -Math.SQRT1_2], [Math.SQRT1_2, -Math.SQRT1_2],
  ];
  const base = Math.max(1, Math.round((profile.width + profile.maxSpacing) * 0.75));
  const maxSteps = Math.min(8, Math.max(1, Math.floor(maxRadius / base)));
  for (let step = 1; step <= maxSteps; step++) {
    const r = step * base;
    for (const [dx, dy] of dirs) {
      const hit = tryAt({ x: Math.round(target.x + dx * r), y: Math.round(target.y + dy * r) });
      if (hit) return hit;
    }
  }
  return undefined;
}
