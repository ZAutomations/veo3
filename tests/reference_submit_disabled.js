'use strict';

const assert = require('node:assert/strict');
const { submitTarget } = require('../reference_submit');

const attributes = new Map([['aria-label', 'Start generation']]);
const button = {
    className: 'disabled:opacity-50',
    classList: { contains: name => button.className.split(/\s+/).includes(name) },
    getAttribute: name => attributes.get(name),
    matches: selector => selector === ':disabled' && button.disabled,
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 20, height: 20 }),
    scrollIntoView() {},
};
let hit = button;
global.document = {
    querySelectorAll: () => [button],
    elementFromPoint: () => hit,
};
global.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });

assert.deepEqual(submitTarget(), { ok: true, cx: 20, cy: 20 });
const disabled = { ok: false, why: 'Start generation is disabled' };
button.disabled = true;
assert.deepEqual(submitTarget(), disabled);
button.disabled = false;
attributes.set('aria-disabled', 'true');
assert.deepEqual(submitTarget(), disabled);
attributes.delete('aria-disabled');
for (const stateClass of ['disabled', 'mat-mdc-button-disabled']) {
    button.className = 'disabled:opacity-50 ' + stateClass;
    assert.deepEqual(submitTarget(), disabled);
}
button.className = 'disabled:opacity-50';
hit = null;
assert.deepEqual(submitTarget(), { ok: false, why: 'Start generation is covered; no click sent' });
console.log('PASS: conditional disabled styling, disabled state and click coverage');
