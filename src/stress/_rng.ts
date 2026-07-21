/**
 * Internal seeded PRNG (mulberry32).
 * Provides deterministic, uniform [0, 1) values from a 32-bit integer seed.
 * Not exported from the public index — consumers use it indirectly via models.
 */

export type Rng = () => number;

/** Returns a mulberry32 PRNG seeded with `seed`. */
export function createRng(seed: number): Rng {
  let s = seed >>> 0;
  return function next(): number {
    s += 0x6d2b79f5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

/** Inclusive integer in [min, max]. */
export function randInt(rng: Rng, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

/** Float in [min, max). */
export function randFloat(rng: Rng, min: number, max: number): number {
  return rng() * (max - min) + min;
}

/** Derive `count` child seeds deterministically from a parent seed. */
export function deriveSeeds(seed: number, count: number): readonly number[] {
  const seeds: number[] = [];
  let current = seed >>> 0;
  for (let i = 0; i < count; i++) {
    current = (Math.imul(current, 1664525) + 1013904223) >>> 0;
    seeds.push(current);
  }
  return seeds;
}
