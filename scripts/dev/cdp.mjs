// Minimal Chrome DevTools Protocol driver for testing the PWA in a throwaway
// headless Chrome profile. Node 22+ (global WebSocket).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function launch({ port = 9333, width = 390, height = 844, mobile = true } = {}) {
    const profile = mkdtempSync(join(tmpdir(), 'cc-chrome-'));
    const chrome = spawn('google-chrome', [
        '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
        '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
        '--password-store=basic', 'about:blank',
    ], { stdio: 'ignore' });
    let targets;
    for (let i = 0; i < 50; i++) {
        try {
            targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            if (targets.some((t) => t.type === 'page')) break;
        } catch { /* not up yet */ }
        await new Promise((r) => setTimeout(r, 200));
    }
    const page = targets.find((t) => t.type === 'page');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

    let nextId = 1;
    const pending = new Map();
    const listeners = [];
    ws.onmessage = (m) => {
        const msg = JSON.parse(m.data);
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(`${msg.error.message}`));
            else resolve(msg.result);
        } else if (msg.method) {
            for (const l of listeners) l(msg);
        }
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });

    const problems = [];
    listeners.push((m) => {
        if (m.method === 'Runtime.exceptionThrown')
            problems.push(`exception: ${m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text}`);
        if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level))
            problems.push(`${m.params.entry.level}: ${m.params.entry.text} ${m.params.entry.url ?? ''}`);
        if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type))
            problems.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile });
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }); // clipboard API needs a focused page

    const api = {
        send,
        problems,
        async grantClipboard(origin) {
            await send('Browser.grantPermissions', { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
        },
        async goto(url) {
            const loaded = new Promise((r) => listeners.push(function l(m) {
                if (m.method === 'Page.loadEventFired') { listeners.splice(listeners.indexOf(l), 1); r(); }
            }));
            await send('Page.navigate', { url });
            await loaded;
        },
        async eval(expression) {
            const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
            if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
            return r.result.value;
        },
        async waitFor(expression, ms = 10000) {
            const end = Date.now() + ms;
            while (Date.now() < end) {
                if (await api.eval(expression).catch(() => false)) return true;
                await new Promise((r) => setTimeout(r, 100));
            }
            throw new Error(`timed out waiting for: ${expression}`);
        },
        async screenshot(file) {
            const { data } = await send('Page.captureScreenshot', { format: 'png' });
            writeFileSync(file, Buffer.from(data, 'base64'));
        },
        async setFile(selector, file) {
            const { root } = await send('DOM.getDocument');
            const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector });
            await send('DOM.setFileInputFiles', { nodeId, files: [file] });
        },
        async close() {
            try { ws.close(); } catch { /* closed */ }
            chrome.kill();
            await new Promise((r) => setTimeout(r, 300));
            rmSync(profile, { recursive: true, force: true });
        },
    };
    return api;
}
