'use strict';
const assert = require('node:assert/strict');
const {findTimelineTrimPoint} = require('../google_vids_prepare');

const target = {contains: hit => hit === target, querySelector: () => target};
const originalDocument = global.document;
const originalGetComputedStyle = global.getComputedStyle;
const originalInnerWidth = global.innerWidth;
try {
    global.innerWidth = 1200;
    global.document = {
        querySelector: selector => selector === '.scene-2' ? target : null,
        elementFromPoint: (x,y) => x === 530 && Math.abs(y - 65.6) < 0.001 ? target : {overlay:true},
    };
    global.getComputedStyle = hit => ({cursor:hit === target ? 'col-resize' : 'default'});

    // At x=500 and handleWidth=100, the 0.30 horizontal offset and 0.32
    // vertical fraction are clear; the old 5-by-3 probe never visited them.
    assert.deepEqual(findTimelineTrimPoint({x:500, top:40, height:80, handleWidth:100,
        distance:400, selector:'.scene-2'}), {x:530, y:65.6});
    assert.equal(findTimelineTrimPoint({x:500, top:40, height:80, handleWidth:100,
        distance:400, selector:'.missing'}), null);
    global.document.elementFromPoint = () => ({overlay:true});
    assert.equal(findTimelineTrimPoint({x:500, top:40, height:80, handleWidth:100,
        distance:400, selector:'.scene-2'}), null);
} finally {
    if (originalDocument === undefined) delete global.document;
    else global.document = originalDocument;
    if (originalGetComputedStyle === undefined) delete global.getComputedStyle;
    else global.getComputedStyle = originalGetComputedStyle;
    if (originalInnerWidth === undefined) delete global.innerWidth;
    else global.innerWidth = originalInnerWidth;
}
console.log('PASS: trim hit-test finds a narrow clear handle point and still blocks missing or fully covered scenes.');
