const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
const DEFAULT = path.join(ROOT, 'Preset References');
const folderNames = require('./preset_reference_folders.json');
const folderName = id => folderNames[id] || id.replace(/^(?:reference|genai)[-_]/, '');
const key = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const LEGACY_PRESET_REFERENCE_HASHES = {
    'reference-wolf-dark-secrets-fable-dialogue': new Set([
        '116669ca560ca79e1d96ccfd2a5026b0e8dc6fe2c47109a36eb9ff1a3278fe21', // original Wolf fedora/long-coat sheet
        '71d863a7db7a3d67d536a8d431d0736a9982a4be55052c2130d3e40e9d2fecfa', // original Companion flat-cap sheet
    ]),
};
function presets() {
    return ['styles.json', 'genai_styles.json'].flatMap(file => {
        const db = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
        return db.styles || db.presets || [];
    }).filter(p => p.id);
}
function ensureFolders() {
    fs.mkdirSync(DEFAULT, {recursive:true});
    for (const p of presets()) fs.mkdirSync(path.join(DEFAULT, folderName(p.id)), {recursive:true});
}
function readStory(source) {
    if (source && typeof source === 'object') return source;
    if (!source || !fs.existsSync(source)) return {};
    if (fs.statSync(source).isDirectory()) {
        const files = fs.readdirSync(source).filter(f => /_story\.json$/i.test(f));
        if (files.length !== 1) return {};
        source = path.join(source, files[0]);
    }
    return JSON.parse(fs.readFileSync(source, 'utf8').replace(/^\uFEFF/, ''));
}
function load(mode, settings, source) {
    settings ||= fs.existsSync(path.join(ROOT,'gui_settings.json')) ? JSON.parse(fs.readFileSync(path.join(ROOT,'gui_settings.json'),'utf8')) : {};
    const enabled = process.env.VEO_PRESET_REFS === undefined
        ? settings.preset_reference_modes?.[mode] ?? true : process.env.VEO_PRESET_REFS === '1';
    if (!enabled) return null;
    const story = readStory(source), catalog = presets();
    const explicit = story.preset_id || story.preset || story.style_id;
    const inferred = catalog.filter(p => (p.label || p.name) === story.niche);
    const id = explicit || (inferred.length === 1 ? inferred[0].id : null);
    if (!id || !catalog.some(p => p.id === id)) return null;
    ensureFolders();
    const config = settings.preset_reference_library?.[id];
    const configured = typeof config === 'string' ? config : config?.folder;
    const legacy = path.join(DEFAULT,id);
    const canonical = path.join(DEFAULT,folderName(id));
    const oldDefault = configured && path.relative(legacy,path.resolve(configured)) === '';
    const folder = configured && !oldDefault ? configured : canonical;
    if (!fs.existsSync(folder)) throw Error(`Preset reference folder does not exist: ${folder}`);
    const blockedHashes = LEGACY_PRESET_REFERENCE_HASHES[id] || new Set();
    const images = dir => fs.readdirSync(dir, {withFileTypes:true}).filter(f=>f.isFile() && /\.(png|jpe?g|webp)$/i.test(f.name));
    const primary = images(folder);
    const referenceFolder = folder===canonical && canonical!==legacy && !primary.length && fs.existsSync(legacy) ? legacy : folder;
    const result = (referenceFolder===folder ? primary : images(referenceFolder)).flatMap(f=>{
        const localFile=path.resolve(referenceFolder,f.name);
        const hash=require('crypto').createHash('sha256').update(fs.readFileSync(localFile)).digest('hex');
        if(blockedHashes.has(hash))return [];
        return [{name:path.parse(f.name).name,localFile,presetReference:true}];
    });
    // Migrate the former approved couple only into its original realistic preset.
    if (id === (/^relationship-dialogue(?:-(?:real|ghibli|3d|colorful-cartoon))?$/.test(settings.gen_preset || '') ? settings.gen_preset : 'relationship-dialogue-real') && !settings.preset_reference_library && settings.agent_saved_couple !== false) {
        for (const name of ['Sarah','SAM']) {
            const file = settings[`couple_${name.toLowerCase()}_file`] || (name === 'SAM' ? settings.couple_george_file : null);
            if (file && fs.existsSync(file) && !result.some(r=>key(r.name)===key(name))) result.push({name,localFile:path.resolve(file),presetReference:true});
        }
    }
    return result;
}
function apply(refs, library) {
    return refs.map(ref => {
        const clean = {...ref};
        if (clean.presetReference) { delete clean.localFile; delete clean.presetReference; }
        const matches = (library || []).filter(r => key(r.name) === key(ref.name));
        if (matches.length > 1) throw Error(`Ambiguous preset reference ${ref.name}: keep one image with that name.`);
        return matches.length ? {...clean,localFile:matches[0].localFile,presetReference:true} : clean;
    }).sort((a,b)=>Number(!a.localFile)-Number(!b.localFile));
}
module.exports = {load, apply, readStory, ensureFolders, key, DEFAULT, folderName};
