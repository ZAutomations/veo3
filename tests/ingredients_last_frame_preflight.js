const assert = require('node:assert/strict');
const { validateStory, scenePrompt } = require('../ingredients_last_frame');
const engine = { opts: { videoModel: 'Omni' }, story: { narrated: false }, scenes: [{}] };
validateStory(engine);
engine.extendPrompts = { 2: 'Continue silently.' };
engine.scenes.push({ veo3_prompt: 'A: "Hello"', dialogue: [{ speaker: 'A', line: 'Hello' }] });
validateStory(engine);
assert.match(scenePrompt(engine, 2), /exact opening composition.*\nA: "Hello"/);
engine.scenes[1] = { veo3_prompt: 'Narration: "The road curved west."' };
engine.story.narrated = true;
validateStory(engine);
assert.match(scenePrompt(engine, 2), /Narration: "The road curved west."/);
engine.story.narrated = false;
assert.match(scenePrompt(engine, 2), /Continue silently/);
engine.extendPrompts = {};
engine.scenes[1].veo3_prompt = 'The cat walks through the doorway.';
assert.match(scenePrompt(engine, 2), /cat walks/);
assert.throws(() => validateStory({opts:{videoModel:'Veo 3.1 - Lite'}}), /requires Omni/);

const driver = require('fs').readFileSync(require.resolve('../veo3_flow_new_ui'), 'utf8');
const run = driver.slice(driver.indexOf('async run()'));
const check = run.indexOf("require('./ingredients_last_frame').validateStory(this)");
assert.ok(check > run.indexOf('await this.loadScenes()') && check < run.indexOf('await this.connect()'));
assert.match(run.slice(0, check), /this\.opts\.lastFrameIngredients && !this\.opts\.refsOnly/);

// A saved 10s composer setting must be overridden for an 8s last-frame story
// before any prompt or submission is handled by the driver.
const settingsStart = driver.indexOf('        // prompt box must be', driver.indexOf('async prepareScene1('));
const settingsEnd = driver.indexOf('        if (!this._refsGenerated', settingsStart);
const configure = new (Object.getPrototypeOf(async function () {}).constructor)(
    'require', 'log', driver.slice(settingsStart, settingsEnd));

(async () => {
    for (const [lastFrameIngredients, sceneSeconds, expected] of [
        [true, 8, 8], [true, 10, 10], [false, 8, 10],
    ]) {
        let selected = 10;
        await configure.call({ opts: { lastFrameIngredients, videoModel: 'Omni' }, sceneSeconds },
            name => {
                assert.equal(name, './ingredients_setup');
                return { prepareVideo: async (_page, { seconds }) => {
                    if (seconds !== undefined) selected = seconds;
                } };
            }, () => {});
        assert.equal(selected, expected);
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
