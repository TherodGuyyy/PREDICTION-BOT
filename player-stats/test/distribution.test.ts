import { cdf, median, overUnder, pmfUpTo, probAtLeast, variance } from '../src/domain/distribution';

describe('negative binomial', () => {
  const dist = { mean: 20, r: 14 };

  it('probabilities add up to 1 and the mean matches', () => {
    const pmf = pmfUpTo(dist, 400);
    const total = pmf.reduce((s, x) => s + x, 0);
    const mean = pmf.reduce((s, x, k) => s + x * k, 0);
    expect(total).toBeCloseTo(1, 6);
    expect(mean).toBeCloseTo(20, 4);
  });

  it('has the textbook variance mean + mean^2 / r', () => {
    const pmf = pmfUpTo(dist, 600);
    const v = pmf.reduce((s, x, k) => s + x * (k - 20) ** 2, 0);
    expect(v).toBeCloseTo(variance(dist), 3);
    expect(variance(dist)).toBeCloseTo(20 + 400 / 14, 9);
  });

  it('cdf rises with k and probAtLeast is its complement', () => {
    expect(cdf(dist, -1)).toBe(0);
    expect(cdf(dist, 10)).toBeLessThan(cdf(dist, 20));
    expect(cdf(dist, 20)).toBeLessThan(cdf(dist, 30));
    expect(probAtLeast(dist, 25) + cdf(dist, 24)).toBeCloseTo(1, 9);
    expect(probAtLeast(dist, 0)).toBe(1);
  });

  it('over and under a half-point line add up to 1', () => {
    const { over, under } = overUnder(dist, 24.5);
    expect(over + under).toBeCloseTo(1, 9);
    expect(over).toBeCloseTo(probAtLeast(dist, 25), 9);
  });

  it('rejects whole-number lines (they can push) and nonsense', () => {
    expect(() => overUnder(dist, 24)).toThrow(RangeError);
    expect(() => overUnder(dist, Number.NaN)).toThrow(RangeError);
    expect(() => pmfUpTo({ mean: 0, r: 5 }, 10)).toThrow(RangeError);
  });

  it('handles a low-count stat like blocks', () => {
    const blocks = { mean: 1, r: 5 };
    const pmf = pmfUpTo(blocks, 30);
    expect(pmf[0]).toBeGreaterThan(0.25);
    expect(pmf[0]).toBeLessThan(0.5);
    expect(median(blocks)).toBe(1);
  });
});
