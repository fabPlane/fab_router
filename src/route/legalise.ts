/**
 * Legalise — turn a pulled centreline into a leg list the angle mode allows and re-check every
 * leg exactly before it may be inserted (docs/DESIGN.md §6 `legalise.ts`). Shaping uses the
 * angle-mode constructions of src/geom (`snap45`, `stairs90`, `simplifyCollinear`); the final
 * gate is the exact `sweepClear` predicate of src/route/clear.ts run leg by leg, which is what
 * makes the router DRC-clean by construction (docs/DESIGN.md §6): nothing reaches the Journal
 * unless every leg passed the same predicate a DRC uses.
 *
 * Neck-down: when the full-width final leg into a Pad does not fit but the Profile's neck width
 * does, the last leg is re-checked (and inserted) at the neck width (spec/api/settings.md
 * `neckWidthUm`). This milestone shapes and checks; pad-entry turn-gap shaping and same-net
 * join/split are left minimal (the same-net exemption already lets a leg touch its own Pad).
 *
 * Public surface: LegaliseResult, TrackPiece, shapeToAngle, legaliseTrail, trackPieces.
 */
import type { Pt, Seg } from "../geom/index.ts";
import { simplifyCollinear, snap45, stairs90 } from "../geom/index.ts";
import type { Layout } from "../../spec/types/layout.ts";
import type { Lattice } from "../lattice/index.ts";
import type { AngleMode } from "../../spec/types/settings.ts";
import { sweepClearOk, type IgnoreSet } from "./clear.ts";
import type { Profile } from "./profile.ts";

export interface LegaliseResult {
  ok: boolean;
  /** The final integer polyline (full width for every leg except a possible neck at the ends). */
  pts: Pt[];
  /** The width of each leg (`pts.length - 1` entries). */
  widths: number[];
}

/** Shape a centreline to the angle mode: any → straight, 45 → octilinear, 90 → axis-aligned. */
export function shapeToAngle(pts: readonly Pt[], mode: AngleMode): Pt[] {
  const s = simplifyCollinear(pts);
  if (s.length <= 1) return s;
  if (mode === "45") return snap45(s);
  if (mode === "90") return stairs90(s);
  return s; // "any"
}

/**
 * One or two candidate shapings of a centreline for the angle mode. The primary corners the
 * diagonal (45) / horizontal (90) leg first; the alternate corners the other leg first, so a
 * short skewed connection blocked one way can still be found the other. "any" has one variant.
 */
export function shapeVariants(pts: readonly Pt[], mode: AngleMode): Pt[][] {
  const s = simplifyCollinear(pts);
  if (s.length <= 1) return [s];
  if (mode === "any") return [s];
  const primary = mode === "45" ? snap45(s) : stairs90(s);
  const alt: Pt[] = [];
  for (let i = 0; i < s.length; i++) {
    const p = s[i]!;
    if (i === 0) { alt.push(p); continue; }
    const a = alt[alt.length - 1]!;
    const dx = p.x - a.x, dy = p.y - a.y;
    if (mode === "45") {
      const m = Math.min(Math.abs(dx), Math.abs(dy));
      if (m > 0 && Math.abs(dx) !== Math.abs(dy)) {
        // Orthogonal run first (along the longer axis), then the 45° leg into p.
        if (Math.abs(dx) > Math.abs(dy)) alt.push({ x: p.x - Math.sign(dx) * m, y: a.y });
        else alt.push({ x: a.x, y: p.y - Math.sign(dy) * m });
      }
    } else if (dx !== 0 && dy !== 0) {
      alt.push({ x: a.x, y: p.y }); // vertical first
    }
    alt.push(p);
  }
  const altS = simplifyCollinear(alt);
  const same = altS.length === primary.length && altS.every((q, i) => q.x === primary[i]!.x && q.y === primary[i]!.y);
  return same ? [primary] : [primary, altS];
}

/** Candidate shapings (1 or 2) for a single leg `a -> b` under `mode`. */
function legVariants(a: Pt, b: Pt, mode: AngleMode): Pt[][] {
  if (mode === "any") return [[a, b]];
  const dx = b.x - a.x, dy = b.y - a.y;
  if (dx === 0 || dy === 0) return [[a, b]];
  if (mode === "45") {
    const adx = Math.abs(dx), ady = Math.abs(dy);
    if (adx === ady) return [[a, b]];
    const m = Math.min(adx, ady);
    const sx = Math.sign(dx), sy = Math.sign(dy);
    const c1: Pt = { x: a.x + sx * m, y: a.y + sy * m };
    const c2: Pt = adx > ady ? { x: b.x - sx * m, y: a.y } : { x: a.x, y: b.y - sy * m };
    return [[a, c1, b], [a, c2, b]];
  }
  return [[a, { x: b.x, y: a.y }, b], [a, { x: a.x, y: b.y }, b]];
}

/** True when at least one angle-mode shaping of `a -> b` passes `sweepClear` at `profile.width`. */
export function legShapedClear(
  layout: Layout, lattice: Lattice, sheet: number, a: Pt, b: Pt, profile: Profile, ignore: IgnoreSet,
): boolean {
  for (const pts of legVariants(a, b, profile.angleMode)) {
    let ok = true;
    for (let i = 0; i + 1 < pts.length; i++) {
      if (!sweepClearOk(layout, lattice, sheet, { a: pts[i]!, b: pts[i + 1]! }, profile, ignore, profile.width)) {
        ok = false; break;
      }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Legalise a single-Sheet centreline: shape it, then check every leg at full width, necking the
 * end legs to `profile.neckWidth` only where the full width is blocked. Falls back to per-leg
 * cornering choice when neither global shaping clears every leg. Returns `ok: false` when any leg
 * is still blocked at the neck width — the caller then leaves the connection incomplete (never
 * inserts a violating leg).
 */
export function legaliseTrail(layout: Layout, lattice: Lattice, sheet: number, centre: readonly Pt[], profile: Profile, ignore: IgnoreSet, allowNeck = true): LegaliseResult {
  const variants = shapeVariants(centre, profile.angleMode);
  let last: LegaliseResult = { ok: false, pts: [], widths: [] };
  for (const pts of variants) {
    last = legaliseShaped(layout, lattice, sheet, pts, profile, ignore, allowNeck);
    if (last.ok) return last;
  }
  const s = simplifyCollinear(centre);
  if (s.length >= 3 && profile.angleMode !== "any") {
    const canNeck = allowNeck && profile.neckWidth > 0 && profile.neckWidth < profile.width;
    const outPts: Pt[] = [s[0]!];
    const outWidths: number[] = [];
    for (let i = 0; i + 1 < s.length; i++) {
      const a = s[i]!, b = s[i + 1]!;
      const isEnd = i === 0 || i + 2 === s.length;
      let matched: { pts: Pt[]; widths: number[] } | undefined;
      for (const lv of legVariants(a, b, profile.angleMode)) {
        const ws: number[] = [];
        let ok = true;
        for (let k = 0; k + 1 < lv.length; k++) {
          const seg: Seg = { a: lv[k]!, b: lv[k + 1]! };
          if (sweepClearOk(layout, lattice, sheet, seg, profile, ignore, profile.width)) {
            ws.push(profile.width);
          } else if (canNeck && isEnd && sweepClearOk(layout, lattice, sheet, seg, profile, ignore, profile.neckWidth)) {
            ws.push(profile.neckWidth);
          } else {
            ok = false; break;
          }
        }
        if (ok) { matched = { pts: lv, widths: ws }; break; }
      }
      if (!matched) return last;
      for (let k = 1; k < matched.pts.length; k++) outPts.push(matched.pts[k]!);
      for (const w of matched.widths) outWidths.push(w);
    }
    if (outWidths.length > 0) return { ok: true, pts: outPts, widths: outWidths };
  }
  return last;
}

/** Check (and neck) one already-shaped polyline; the caller supplies the shaping. */
function legaliseShaped(layout: Layout, lattice: Lattice, sheet: number, pts: readonly Pt[], profile: Profile, ignore: IgnoreSet, allowNeck: boolean): LegaliseResult {
  const n = pts.length - 1;
  if (n < 1) return { ok: false, pts: [], widths: [] };
  const widths: number[] = new Array(n).fill(profile.width);
  const canNeck = allowNeck && profile.neckWidth > 0 && profile.neckWidth < profile.width;
  for (let i = 0; i < n; i++) {
    const seg: Seg = { a: pts[i]!, b: pts[i + 1]! };
    if (sweepClearOk(layout, lattice, sheet, seg, profile, ignore, profile.width)) continue;
    // Neck only the first and last legs (pad entry / exit).
    if (canNeck && (i === 0 || i === n - 1) && sweepClearOk(layout, lattice, sheet, seg, profile, ignore, profile.neckWidth)) {
      widths[i] = profile.neckWidth;
      continue;
    }
    return { ok: false, pts: [], widths: [] };
  }
  return { ok: true, pts: pts.slice(), widths };
}

/** One Track's worth of a legalised centreline: a maximal run of legs sharing a width. */
export interface TrackPiece { pts: Pt[]; width: number }

/** Split a legalised centreline into Tracks, breaking where the leg width changes (neck-down). */
export function trackPieces(pts: readonly Pt[], widths: readonly number[]): TrackPiece[] {
  const out: TrackPiece[] = [];
  if (widths.length === 0 || pts.length < 2) return out;
  let start = 0;
  for (let i = 1; i <= widths.length; i++) {
    if (i === widths.length || widths[i] !== widths[start]) {
      out.push({ pts: pts.slice(start, i + 1), width: widths[start]! });
      start = i;
    }
  }
  return out;
}
