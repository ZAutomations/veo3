'use strict';
const path = require('node:path');
const {connectAutomationBrowser} = require('./automation_browser');
const fs = require('node:fs');
const accountManager = require('./account_manager');
const selectionFile = path.join(__dirname,'logs','desktop','vids_account.json');
const root = path.join(process.env.LOCALAPPDATA || require('node:os').homedir(), 'veo3-google-vids-standalone');
function selectedAccount() {
    if (!fs.existsSync(selectionFile)) return null;
    return accountManager.findAccount(accountManager.load(), JSON.parse(fs.readFileSync(selectionFile,'utf8')).profile);
}

function accountAction(message) {
    return Error('VIDS_ACCOUNT_ACTION_REQUIRED: ' + message);
}

async function open(port, account, connect = connectAutomationBrowser) {
    if (!account || !/^[a-z0-9_-]+$/i.test(account.profile || '')) {
        throw accountAction('Choose an account in Google Vids Standalone Accounts.');
    }
    if (Number(port) !== 9323) throw accountAction('Standalone requires Chrome port 9323.');
    const directory = path.join(root,'accounts',account.profile);
    const expected = path.join(directory,'Default');
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    const expectedRoot = normalize(root);
    for (let attempt = 0; attempt < 2; attempt++) {
        const browser = await connect({
            browserURL:'http://127.0.0.1:' + port,
            foregroundOnLaunch:true,
            plan:() => ({exe:require('./veo3_flow_new_ui').CONFIG.CHROME_EXE,dir:directory,profile:'Default'}),
        });
        let probe, actual;
        try {
            probe = await browser.newPage();
            await probe.goto('chrome://version/', {waitUntil:'domcontentloaded'});
            await probe.waitForSelector('#profile_path',{timeout:5000});
            actual = await probe.$eval('#profile_path',node => node.textContent.trim());
        } catch (error) {
            browser.disconnect();
            throw error;
        } finally {
            if (probe) await probe.close().catch(()=>{});
        }
        if (actual && normalize(actual) === normalize(expected)) return browser;
        const relative = actual && path.relative(expectedRoot,normalize(actual));
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
            await browser.close();
            continue;
        }
        browser.disconnect();
        throw accountAction('Port 9323 is occupied by a different Chrome session.');
    }
    throw accountAction('Could not open the selected Google Vids Chrome session.');
}

async function activate(label, port) {
    const account = accountManager.findAccount(accountManager.load(), label);
    const browser = await open(port, account);
    try {
        const home = 'https://docs.google.com/videos/u/0/';
        const page = (await browser.pages()).find(tab => tab.url() === home) || await browser.newPage();
        if (page.url() !== home) await page.goto(home,{waitUntil:'domcontentloaded'});
        await page.bringToFront();
        fs.mkdirSync(path.dirname(selectionFile),{recursive:true});
        const temporary = selectionFile + '.' + process.pid + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify({profile:account.profile}));
        fs.renameSync(temporary, selectionFile);
        console.log('Google Vids Chrome ready on port ' + port + ': ' + account.label);
        if (new URL(page.url()).hostname === 'accounts.google.com') console.log('Sign in in this Google Vids Chrome window.');
    } finally { browser.disconnect(); }
}

module.exports = {open, accountAction, selectedAccount};
if (require.main === module) activate(process.argv[2],process.argv[3]).catch(error => {
    console.error(error.message);
    process.exitCode = 2;
});
