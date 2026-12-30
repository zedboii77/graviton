/**
 * Settings are saved as one file, and other things write to it too: approving a tool with "always",
 * agy itself, or another browser tab. This puts the edits made here on top of the newest version,
 * so saving does not undo what changed elsewhere in the meantime.
 */
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function rebaseSettings<T extends object>(base: T, mine: T, theirs: T, depth = 2): T {
  const b = base as Obj;
  const m = mine as Obj;
  const t = theirs as Obj;
  const out: Obj = {};
  // Newest first, so keys keep the order they have in the file.
  for (const key of new Set([...Object.keys(t), ...Object.keys(m)])) {
    let value: unknown;
    if (same(m[key], b[key])) value = t[key];
    else if (depth > 1 && isObj(m[key]) && isObj(t[key])) {
      value = rebaseSettings(isObj(b[key]) ? b[key] : {}, m[key], t[key], depth - 1);
    } else if (isList(m[key]) && isList(t[key])) {
      const [was, now, latest] = [isList(b[key]) ? b[key] : [], m[key], t[key]];
      const removed = new Set(was.filter((x) => !now.includes(x)));
      value = [...latest.filter((x) => !removed.has(x)), ...now.filter((x) => !was.includes(x) && !latest.includes(x))];
    } else value = m[key];
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}
