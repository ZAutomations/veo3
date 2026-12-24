const assert = require('node:assert/strict');
const {applySettings} = require('../google_vids_prepare');

function settingsPage({acceptKeyboard = false, acceptEnd = false, commitDuration = true, maximum = '10'} = {}) {
    let open = false;
    let duration = '5';
    const events = [];
    const trigger = '[aria-label^="Generation settings:"]';
    const summary = () => `Generation settings: Omni, 1080p, Landscape, 1 variation, ${duration} seconds`;
    const settings = {getAttribute: summary, closest: () => null};
    class RangeInput {
        type = 'range';
        min = '5';
        max = maximum;
        step = '1';
        value = '5';
        closest() { return null; }
        dispatchEvent(event) {
            assert.equal(event.bubbles, true);
            events.push(event.type);
            if (commitDuration && event.type === 'change') duration = this.value;
        }
    }
    const slider = new RangeInput();
    const handle = element => ({
        isVisible: async () => true,
        evaluate: async (fn, arg) => fn(element, arg),
        click: async () => { open = true; },
        focus: async () => {},
    });
    return {
        events,
        page: {
            $$: async selector => [handle(selector === trigger ? settings : slider)],
            $: async () => ({isVisible: async () => open}),
            $eval: async (_, fn) => fn(settings),
            waitForSelector: async (_, options) => assert.equal(open, Boolean(options.visible)),
            waitForFunction: async (fn, _, ...args) => {
                if (!fn(...args)) throw Error('Offline settings confirmation timed out');
            },
            keyboard: {
                press: async key => {
                    if (key === 'Escape') open = false;
                    if (acceptEnd && key === 'End') duration = slider.max;
                    if (acceptKeyboard && key === 'ArrowUp') duration = String(Number(duration) + 1);
                },
            },
        },
        settings,
        RangeInput,
    };
}

async function check(options, expectedEvents, expectedFailure) {
    const {page, settings, events, RangeInput} = settingsPage(options);
    global.document = {querySelector: () => settings};
    global.HTMLInputElement = RangeInput;
    try {
        const apply = applySettings(page, {seconds:10, aspect:'16:9', resolution:'1080p'});
        if (expectedFailure) await assert.rejects(apply, /did not confirm 10s.*5 seconds/);
        else await apply;
        assert.deepEqual(events, expectedEvents);
    } finally {
        delete global.document;
        delete global.HTMLInputElement;
    }
}

async function main() {
    await check({}, ['input', 'change']);
    await check({acceptKeyboard:true, maximum:'15'}, []);
    await check({acceptEnd:true, commitDuration:false}, []);
    await check({commitDuration:false}, ['input', 'change'], true);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
