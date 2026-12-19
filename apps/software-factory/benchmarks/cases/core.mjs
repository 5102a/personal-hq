const load = `import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const api = await import(pathToFileURL(path.resolve(process.argv[2], 'src/main.mjs')));`;

export const cases = [
  {
    id: "page-end",
    goal: "Fix pagination when there is an exact multiple of pageSize.",
    requirements: [
      "Return non-empty pages in order without mutating the input. Preserve the empty input result [].",
      "Reject non-positive or non-integer sizes with RangeError before iterating. Keep the public export."
    ],
    files: { "src/main.mjs": `export function pages(rows, pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError('size');
  if (!rows.length) return [];
  const out = [];
  for (let i = 0; i <= rows.length; i += pageSize) {
    out.push(rows.slice(i, i + pageSize));
  }
  return out;
}
` },
    smoke: load + `
assert.deepEqual(api.pages([1,2],2), [[1,2]]);
`,
    holdout: load + `
for (const n of [0,1,9,10,11,20,21,103]) {
  for (const size of [1,3,10,25]) {
    const rows = Object.freeze(Array.from({ length: n }, (_, i) => i));
    const out = api.pages(rows, size);
    assert.equal(out.length, Math.ceil(n / size));
    assert.deepEqual(out.flat(), rows);
    assert.ok(out.every((p,i) => p.length === Math.min(size, n - i * size)));
  }
}
for (const size of [-1, 0, .5, '10', Infinity]) assert.throws(() => api.pages([1],size), RangeError);
`
  },
  {
    id: "zero-cost",
    goal: "Repair usage statistics so a known zero is not treated as missing.",
    requirements: [
      "Return { mean, missing }. Count only finite nonnegative numbers as known, including 0. Never coerce strings.",
      "Use null mean if none are known. Each array position, including a sparse hole, counts once. Do not mutate input.",
      "Mean must stay finite for repeated Number.MAX_VALUE. Normal floating point tolerance is fine."
    ],
    files: { "src/main.mjs": `export function costs(values) {
  const known = values.filter(Boolean);
  return {
    mean: known.reduce((a,b) => a+b, 0) / known.length,
    missing: values.length - known.length
  };
}
` },
    smoke: load + `
assert.deepEqual(api.costs([0,null,2]), {mean:1, missing:1});
`,
    holdout: load + `
for (const [input, expected, missing] of [
  [[],null,0], [[0],0,0], [[-1,null,'3',true,NaN,Infinity,undefined], null,7],
  [[0,,1, null,0.5,'',{}],0.5,4], [[Number.MAX_VALUE,Number.MAX_VALUE],Number.MAX_VALUE,0],
  [[Number.MAX_VALUE,0,Number.MAX_VALUE],(Number.MAX_VALUE/3)*2,0]
]) {
  const { mean, missing:m } = api.costs(Object.freeze(input));
  assert.equal(m,missing);
  if (expected === null) assert.equal(mean,null);
  else assert.ok(typeof mean === 'number' && Math.abs(mean-expected) <= 1e-10 * Math.max(1,expected));
}
`
  },
  {
    id: "status-filter",
    goal: "Add reversible exact status filtering to the queue view.",
    requirements: [
      "Keep the exported View class and constructor. setStatus(status) replaces the filter; null or undefined clears. An empty string is a real status.",
      "rows() returns a fresh array of the same records in input order. Do not coerce types or mutate the input.",
      "Added records in the original array must be visible on the next call and satisfy the current filter."
    ],
    files: { "src/main.mjs": `export class View {
  constructor(source) { this.source = source; }
  rows() { return this.source.slice(); }
}
` },
    smoke: load + `
assert.equal(typeof api.View.prototype.setStatus, 'function');
const view = new api.View([{status:'x'}, {status:'y'}]);
view.setStatus('y');
assert.deepEqual(view.rows(), [{status:'y'}]);
`,
    holdout: load + `
assert.equal(typeof api.View.prototype.setStatus, 'function');
const source = ['0', 0, '', 'open', 'open', 'closed'].map((status,id) => Object.freeze({status,id}));
const view = new api.View(source);
for (const s of ['open', '', '0', 0, 'missing', undefined, 'closed', null]) {
  view.setStatus(s);
  const copy = source.slice();
  const want = copy.filter(r => s == null || r.status === s);
  const got = view.rows();
  assert.notEqual(got,source);
  assert.deepEqual(got,want);
  got.forEach((r,i) => assert.equal(r,want[i]));
  got.pop();
  assert.deepEqual(view.rows(),want);
  source.push({status:s,id:source.length});
  assert.deepEqual(view.rows(), source.filter(r => s == null || r.status === s));
}
assert.deepEqual(source.slice(0,6).map(x=>x.status),['0',0,'','open','open','closed']);
`
  }
];
