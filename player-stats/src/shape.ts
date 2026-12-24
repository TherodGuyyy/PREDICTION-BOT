/**
 * describeShape: turns a big JSON document into a small "map" of its structure.
 *
 * Why this exists: the probe asks real websites for data, and we want to learn
 * WHAT FIELDS they offer without storing thousands of lines. For example:
 *
 *   { game: { gameId: "0022600321", homeTeam: { players: [ {name: "A", ...} ] } } }
 *
 * becomes
 *
 *   { game: { gameId: "string", homeTeam: { players: "array(13) of { name: string, ... }" } } }
 *
 * Only the first element of an array is described (arrays are uniform in
 * practice), and depth is capped so the report stays readable.
 */

export type Shape = string | { [key: string]: Shape };

const MAX_KEYS = 40;

export function describeShape(value: unknown, maxDepth = 5): Shape {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return 'array(0)';
    }
    if (maxDepth <= 0) {
      return `array(${value.length})`;
    }
    const inner = describeShape(value[0], maxDepth - 1);
    return { [`array(${value.length}) of`]: inner };
  }
  if (typeof value === 'object') {
    if (maxDepth <= 0) {
      return 'object';
    }
    const entries = Object.entries(value as Record<string, unknown>);
    const out: { [key: string]: Shape } = {};
    for (const [key, inner] of entries.slice(0, MAX_KEYS)) {
      out[key] = describeShape(inner, maxDepth - 1);
    }
    if (entries.length > MAX_KEYS) {
      out['...'] = `${entries.length - MAX_KEYS} more keys`;
    }
    return out;
  }
  return typeof value;
}
