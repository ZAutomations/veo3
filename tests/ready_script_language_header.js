'use strict';
const assert=require('assert');
const parser=require('../ready_script_parser');
const sample=require('./all_presets_ready_import').sample;

const source=sample(require('../write_story').presetLists().find(p=>p.id==='3d-zack-style'),8)
 .replace(/^Story 1$/m,'===== STORY 01 LANGUAGE en =====');
const parsed=parser.parse(source)[0];
assert.strictEqual(parsed.storyNumber,1);
assert.strictEqual(parsed.languages,undefined);
assert.strictEqual(parsed.clips.length,2);
assert.strictEqual(parsed.clips[0].narration,'A small kind gesture changes the mood as the garden grows quiet, bringing these two neighbors closer together after a difficult and unusually busy day.');

assert.throws(()=>parser.parse(source.replace('LANGUAGE en','LANGUAGE xx')),
 error=>error.permanent&&error.code==='IMPORT_VALIDATION_FAILED');
console.log('PASS: explicit story/language import header parses while unsupported language codes remain blocked.');
