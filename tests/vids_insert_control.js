const assert = require('node:assert/strict');
const {findInsertControlForResult} = require('../google_vids_prepare');

const label = 'Generated video: Saved clip 4, 8 seconds';
const makeButton = (attributes = {}) => ({
    textContent:'',
    getAttribute:name => attributes[name] || null,
    closest:function(selector) {
        return /disabled|aria-hidden/.test(selector) &&
            (attributes.disabled !== undefined || attributes['aria-disabled'] === 'true' || attributes['aria-hidden'] === 'true') ? this : null;
    },
    getClientRects:() => [{}],
});
const makeVideo = (parent, videoLabel = label) => ({
    parentElement:parent,
    getAttribute:name => name === 'aria-label' ? videoLabel : null,
    closest:() => null,
    getClientRects:() => [{}],
});
const makeDocument = (controls = [makeButton({'aria-label':'Insert'})], videoLabels = [label]) => {
    const body = {parentElement:null};
    const card = {
        parentElement:body,
        querySelectorAll:selector => selector.startsWith('video[') ? videos : controls,
    };
    const videos = videoLabels.map(item => makeVideo(card, item));
    return {body, card, videos, querySelectorAll:() => videos};
};
global.getComputedStyle = () => ({visibility:'visible'});

const changedClassDocument = makeDocument();
assert.equal(changedClassDocument.videos[0].closest('[class*="SuccessfulvideogenerationthumbnailVideoGenerationThumbnailWithPromptContainer"]'), null,
    'the old generated-class lookup cannot find a card after the UI class changes');
const originalDocument = global.document;
try {
    global.document = changedClassDocument;
    assert.equal(findInsertControlForResult(label), changedClassDocument.card.querySelectorAll('button')[0],
        'the matching saved result is found through its semantic video and nearest owning container');
    global.document = makeDocument([], [label, label]);
    assert.equal(findInsertControlForResult(label), null, 'ambiguous matching result videos remain blocked');
    global.document = makeDocument([makeButton({'aria-label':'Insert', 'aria-disabled':'true'})]);
    assert.equal(findInsertControlForResult(label), null, 'disabled Insert controls remain blocked');
} finally {
    if (originalDocument === undefined) delete global.document;
    else global.document = originalDocument;
}

delete global.getComputedStyle;
console.log('PASS: Insert discovery survives generated CSS class changes and stays blocked for ambiguous or disabled controls.');
