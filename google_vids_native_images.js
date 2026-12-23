'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {referenceAction} = require('./google_vids_references');

const sidebar = '.genAiImageSidebarEl';
const promptBox = sidebar + ' textarea.docs-image-synthesis-search-bar-input';
const createButton = sidebar + ' button.image-synthesis-creation-button[aria-label="Create"]';

async function results(page) {
    return page.$$eval(sidebar + ' img.docs-image-synthesis-item', images => images.filter(image =>
        image.getClientRects().length && image.complete && image.naturalWidth >= 256 && image.naturalHeight >= 256)
        .map(image => image.currentSrc || image.src).filter(Boolean));
}

async function download(page, src, destination) {
    const temporary = destination + '.' + process.pid + '.image';
    const converted = destination + '.' + process.pid + '.png';
    try {
        const data = await page.evaluate(async url => {
            const response = await fetch(url);
            if (!response.ok || !response.headers.get('content-type')?.startsWith('image/')) return '';
            const blob = await response.blob();
            return await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(',').at(-1));
                reader.onerror = reject;
                reader.readAsDataURL(blob);
            });
        }, src).catch(() => '');
        if (data) fs.writeFileSync(temporary, Buffer.from(data, 'base64'), {flag:'wx'});
        else {
            const url = new URL(src);
            if (url.protocol !== 'https:' || !/(^|\.)(googleusercontent\.com|google\.com|gstatic\.com)$/.test(url.hostname)) {
                throw referenceAction('Google Vids did not expose a downloadable image URL.');
            }
            const session = await page.createCDPSession();
            let handle;
            try {
                const {frameTree} = await session.send('Page.getFrameTree');
                const {resource} = await session.send('Network.loadNetworkResource', {
                    frameId:frameTree.frame.id, url:src, options:{disableCache:false,includeCredentials:true},
                });
                if (!resource.success || !resource.stream) throw referenceAction('Google Vids returned an image that could not be downloaded.');
                handle = resource.stream;
                const stream = fs.openSync(temporary, 'wx');
                try {
                    while (true) {
                        const part = await session.send('IO.read', {handle,size:262144});
                        if (part.data) fs.writeSync(stream, Buffer.from(part.data, part.base64Encoded ? 'base64' : 'utf8'));
                        if (part.eof) break;
                    }
                } finally { fs.closeSync(stream); }
            } finally {
                if (handle) await session.send('IO.close',{handle}).catch(()=>{});
                await session.detach().catch(()=>{});
            }
        }
        execFileSync('ffmpeg', ['-v','error','-i',temporary,'-frames:v','1',converted], {windowsHide:true});
        fs.linkSync(converted, destination);
    } finally {
        fs.rmSync(temporary,{force:true});
        fs.rmSync(converted,{force:true});
    }
}

async function prepareMissing(page, pending, singleControl) {
    if (!pending.length) return;
    const rail = await singleControl(page, 'button[aria-label="Generate an image"]');
    if (await rail.evaluate(button => button.getAttribute('aria-pressed') !== 'true')) await rail.click();
    await page.waitForSelector(promptBox,{visible:true,timeout:15000});
    let lastPrompt = '';
    for (const {file,prompt} of pending) {
        fs.mkdirSync(path.dirname(file),{recursive:true});
        if (fs.existsSync(file)) continue;
        const receipt = file + '.vids-image-pending.json';
        const project = page.url().split(/[?#]/)[0];
        let baseline;
        if (fs.existsSync(receipt)) {
            const saved = JSON.parse(fs.readFileSync(receipt,'utf8'));
            if (saved.project !== project || saved.prompt !== prompt) {
                throw referenceAction('The previous request for ' + path.basename(file) + ' belongs to another draft or project.');
            }
            baseline = new Set(saved.baseline);
        } else {
            const input = await singleControl(page, promptBox);
            const existing = await input.evaluate(box => box.value.trim());
            if (existing && existing !== prompt && existing !== lastPrompt) throw referenceAction('An unrelated image prompt is open in Google Vids.');
            baseline = new Set(await results(page));
            await input.click();
            const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
            await page.keyboard.down(modifier);
            try { await page.keyboard.press('a'); }
            finally { await page.keyboard.up(modifier); }
            await page.keyboard.press('Backspace');
            await page.keyboard.type(prompt);
            if (await input.evaluate(box => box.value.trim()) !== prompt) throw referenceAction('Could not verify the image prompt.');
            const create = await page.waitForSelector(createButton+':enabled',{visible:true,timeout:12000})
                .catch(() => { throw referenceAction('Google Vids Image Create is unavailable for ' + path.basename(file) + '.'); });
            fs.writeFileSync(receipt,JSON.stringify({project,prompt,baseline:[...baseline]}),{flag:'wx'});
            await create.click();
            console.log('Google Vids reference generation started: ' + path.basename(file));
        }
        const deadline = Date.now()+180000;
        let newImages = [];
        while (Date.now()<deadline) {
            newImages = [...new Set((await results(page)).filter(src=>!baseline.has(src)))];
            if (newImages.length) break;
            await new Promise(resolve=>setTimeout(resolve,2000));
        }
        if (!newImages.length) throw referenceAction('No verified image result for ' + path.basename(file) + '. Its request is saved for retry.');
        await download(page,newImages[0],file);
        fs.unlinkSync(receipt);
        lastPrompt = prompt;
        console.log('Google Vids reference saved: ' + path.basename(file));
    }
}

module.exports = {prepareMissing};
