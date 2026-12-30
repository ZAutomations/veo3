const assert = require('node:assert/strict');
const {resolveVerifiedDuplicateCards} = require('../google_vids_prepare');

const first = {number:4, index:2};
const second = {number:4, index:5};
assert.deepEqual(resolveVerifiedDuplicateCards([first, second], 'media-object-4', 'media-object-4'), [first]);
assert.deepEqual(resolveVerifiedDuplicateCards([first, second], 'media-object-4', 'different-object'), [first, second]);
assert.deepEqual(resolveVerifiedDuplicateCards([first, second], '', ''), [first, second]);
assert.deepEqual(resolveVerifiedDuplicateCards([first], 'media-object-4', 'media-object-4'), [first]);
console.log('PASS: only an exact same-project scene-object receipt resolves duplicate gallery candidates without selecting the timeline scene.');
