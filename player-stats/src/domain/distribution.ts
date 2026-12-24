/**
 * Negative binomial distribution: the standard shape for "how many times does
 * a player do X in a game" (points, rebounds, assists, blocks...).
 *
 * Why not a bell curve? Counting stats cannot go below zero, are lumpy at the
 * low end (a player averaging 1.0 blocks has many 0s and 1s and a few 3s), and
 * vary MORE than a plain Poisson count would, because minutes, matchup and
 * hot/cold nights all change from game to game. The negative binomial has two
 * knobs for exactly that:
 *   mean         the expected number
 *   dispersion r how tightly results cluster around the mean
 *                (small r = very swingy, large r = close to a Poisson count)
 *   variance = mean + mean^2 / r
 *
 * Everything here is a pure function: numbers in, numbers out.
 */

const MAX_TERMS = 2000; // safety stop for the summation loops

export interface NegBin {
  mean: number;
  r: number;
}

export function variance({ mean, r }: NegBin): number {
  return mean + (mean * mean) / r;
}

/** Probability mass for 0..maxK, computed with the standard recurrence (no big factorials). */
export function pmfUpTo({ mean, r }: NegBin, maxK: number): number[] {
  if (!(mean > 0) || !(r > 0) || maxK < 0) {
    throw new RangeError(`invalid negative binomial (mean=${mean}, r=${r}, maxK=${maxK})`);
  }
  const p = mean / (r + mean);
  const out: number[] = new Array<number>(maxK + 1);
  out[0] = Math.exp(r * Math.log(r / (r + mean)));
  for (let k = 0; k < maxK; k += 1) {
    out[k + 1] = (out[k] as number) * ((k + r) / (k + 1)) * p;
  }
  return out;
}

/** P(X <= k) for whole numbers k. */
export function cdf(dist: NegBin, k: number): number {
  if (k < 0) {
    return 0;
  }
  const upTo = Math.min(Math.floor(k), MAX_TERMS);
  return Math.min(1, pmfUpTo(dist, upTo).reduce((sum, x) => sum + x, 0));
}

/** P(X >= k): "reaches at least k", e.g. 25+ points. */
export function probAtLeast(dist: NegBin, k: number): number {
  return k <= 0 ? 1 : Math.max(0, 1 - cdf(dist, k - 1));
}

/**
 * Over/under for a half-point line such as 24.5:
 *   over  = reaches 25 or more, under = 24 or fewer. They always add up to 1.
 * Whole-number lines can push (land exactly on the line), so they are not supported here.
 */
export function overUnder(dist: NegBin, line: number): { over: number; under: number } {
  if (!Number.isFinite(line) || Math.abs(line * 2 - Math.round(line * 2)) > 1e-9 || Number.isInteger(line)) {
    throw new RangeError(`line must be a half point such as 24.5, got ${line}`);
  }
  const under = cdf(dist, Math.floor(line));
  return { over: 1 - under, under };
}

/** The value that splits outcomes 50/50: the smallest k with P(X <= k) >= 0.5. */
export function median(dist: NegBin): number {
  let total = 0;
  const pmf = pmfUpTo(dist, MAX_TERMS);
  for (let k = 0; k < pmf.length; k += 1) {
    total += pmf[k] as number;
    if (total >= 0.5) {
      return k;
    }
  }
  return MAX_TERMS;
}
