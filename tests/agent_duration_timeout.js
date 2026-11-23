'use strict';
const assert = require('node:assert/strict');
const { readDurations, assess } = require('../agent_duration_check');

async function main() {
 const targets = Array.from({length: 5}, (_, i) => ({scene: i + 2, assetId: 'asset-' + i}));
 let top = 0, scan = 0, marked, elapsed = 0;
 const attempts = new Map();
 const page = {
  browser: () => ({pages: async () => []}),
  async evaluate(fn, value) {
   if (fn.name === 'metrics') return {top, scroll: 700, client: 100};
   if (fn.name === 'scrollToPosition') {
    top = Math.min(value, 600);
    if (top === 0) scan++;
   }
   if (fn.name === 'markTile') {
    marked = value.assetId;
    return true;
   }
  },
 };
 const rows = await readDurations(page, targets, {
  sleep: async ms => {elapsed += ms;},
  // Overlapping mounted rows are returned again at successive scroll positions.
  snapshot: async () => targets.slice(0, top < 360 ? 4 : 5),
  read: async () => {
   attempts.set(marked, (attempts.get(marked) || 0) + 1);
   if (marked === targets[4].assetId && scan === 2) return 8;
   elapsed += 8000;
   return null;
  },
 });
 assert(elapsed < 240000, `Grid metadata consumed ${elapsed}ms of the 240000ms audit timeout`);
 assert.deepEqual([...attempts.values()], [3, 3, 3, 3, 2]);
 assert.equal(rows[4].duration, 8);
 assert.throws(() => assess(rows, 8), /actual unverified/);
 console.log('PASS: overlapping grid rows retry once per scan and missing durations still block advancement.');
}

main().catch(error => {console.error(error); process.exitCode = 1;});
