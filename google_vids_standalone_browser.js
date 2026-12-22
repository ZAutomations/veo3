'use strict';
const path = require('node:path');
const {connectAutomationBrowser} = require('./automation_browser');

async function open(port, profile, connect = connectAutomationBrowser) {
    const root = path.join(process.env.LOCALAPPDATA || require('node:os').homedir(), 'veo3-google-vids-standalone');
    if (profile && !/^[a-z0-9_-]+$/i.test(profile)) throw Error('Invalid standalone account profile.');
    const dir = profile ? path.join(root, 'accounts', profile) : root;
    const equal = (a, b) => process.platform === 'win32'
        ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
        : path.resolve(a) === path.resolve(b);
    const options = {
        browserURL:'http://127.0.0.1:' + port,
        foregroundOnLaunch:true,
        launchArgs:['--enable-automation'],
        plan:() => ({exe:require('./veo3_flow_new_ui').CONFIG.CHROME_EXE, dir, profile:'Default'}),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
        const browser = await connect(options);
        let runningDir;
        try {
            const session = await browser.target().createCDPSession();
            try {
                const {arguments: args} = await session.send('Browser.getBrowserCommandLine');
                runningDir = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
            } finally { await session.detach().catch(() => {}); }
        } catch {}
        if (runningDir && equal(runningDir, dir)) return browser;
        if (!runningDir && !profile) return browser; // Existing legacy standalone session.
        const relative = runningDir && path.relative(root, runningDir);
        if (runningDir && (equal(runningDir, root) || relative.startsWith('accounts' + path.sep))) {
            await browser.close();
            continue;
        }
        browser.disconnect();
        throw Error('Close the existing Chrome window on the standalone port, then retry to open the selected account profile.');
    }
    throw Error('Could not open the selected Google Vids standalone profile.');
}
module.exports = {open};
