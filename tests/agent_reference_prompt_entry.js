'use strict';

const assert = require('node:assert/strict');
const { insertPrompt } = require('../generate_refs');

function fixture({ extraVisibleComposer = false, dropText = false } = {}) {
    const document = { activeElement: null };
    function editor(visible, text = '') {
        return {
            isContentEditable: true,
            isConnected: true,
            innerText: text,
            getBoundingClientRect: () => ({ width: visible ? 300 : 0, height: visible ? 60 : 0 }),
            focus() { if (visible) document.activeElement = this; },
        };
    }
    const hidden = editor(false);
    const unrelated = editor(true, 'Leave this alone');
    const composer = editor(true, 'Previous prompt');
    const composers = extraVisibleComposer ? [composer, editor(true)] : [composer];
    document.querySelector = () => hidden;
    document.querySelectorAll = selector => selector.startsWith('flow-base-prompt-box')
        ? [hidden, ...composers] : [hidden, unrelated, ...composers];

    async function evaluate(fn, ...args) {
        global.document = document;
        global.getComputedStyle = () => ({ visibility: 'visible' });
        try { return fn(...args); }
        finally { delete global.document; delete global.getComputedStyle; }
    }
    const page = {
        evaluate,
        async evaluateHandle(fn, ...args) {
            const node = await evaluate(fn, ...args);
            return { evaluate: (callback, ...values) => evaluate(callback, node, ...values), dispose: async () => {} };
        },
        keyboard: {
            down: async () => {},
            up: async () => {},
            async press(key) {
                if (key === 'Backspace' && document.activeElement) document.activeElement.innerText = '';
            },
        },
        async createCDPSession() {
            return {
                async send(method, { text }) {
                    assert.equal(method, 'Input.insertText');
                    if (!dropText && document.activeElement) document.activeElement.innerText = text;
                },
                detach: async () => {},
            };
        },
    };
    return { page, composer, unrelated };
}

(async () => {
    const prompt = 'Reference image prompt\nWith a second line';
    const { page, composer, unrelated } = fixture();
    assert.equal(await insertPrompt(page, prompt, true), true);
    assert.equal(composer.innerText, prompt);
    assert.equal(unrelated.innerText, 'Leave this alone');
    const ambiguous = fixture({ extraVisibleComposer: true });
    assert.equal(await insertPrompt(ambiguous.page, prompt, true), false);
    assert.equal(ambiguous.composer.innerText, 'Previous prompt');
    const dropped = fixture({ dropText: true });
    assert.equal(await insertPrompt(dropped.page, prompt, true), false);
    console.log('PASS: Agent reference prompt targeting and readback');
})().catch(error => { console.error(error); process.exitCode = 1; });
