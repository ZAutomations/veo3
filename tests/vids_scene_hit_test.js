const assert = require('node:assert/strict');
const {findTimelineScenePoint} = require('../google_vids_prepare');

const scene = {
    getAttribute: name => name === 'data-slide-page-id' ? 'scene-4' : null,
    getBoundingClientRect: () => ({x:100,y:40,width:200,height:80}),
    contains: hit => hit === scene,
};
const originalDocument = global.document;
try {
    global.document = {
        querySelectorAll: () => [scene],
        elementFromPoint: (x,y) => {
            // Simulate a toolbar/control overlay covering the nine positions
            // used by the previous hit test, with the scene's left edge clear.
            if (x >= 170 && x <= 230 && y >= 56 && y <= 104) return {overlay:true};
            return scene;
        },
    };
    assert.deepEqual(findTimelineScenePoint('scene-4'), {x:120,y:48});
    global.document.elementFromPoint = () => ({overlay:true});
    assert.equal(findTimelineScenePoint('scene-4'), null);
    assert.equal(findTimelineScenePoint('missing'), null);
} finally {
    if (originalDocument === undefined) delete global.document;
    else global.document = originalDocument;
}
console.log('PASS: scene selection probes an uncovered part of the exact scene and stays blocked when fully covered.');
