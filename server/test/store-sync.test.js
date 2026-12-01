// Runs the extension's sync engine (lib/store.js) under real gjs against a
// real server, including a server outage in the middle.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createClipCloud } from '../src/app.js';

const here = dirname(fileURLToPath(import.meta.url));
const extDir = join(here, '..', '..', 'extension', 'clipcloud@mr-ceo7');
const SECRET = 'store-test-secret-0123456789';

function startServer(dataDir, port = 0) {
    const cc = createClipCloud({ pairSecret: SECRET, dataDir });
    const server = createServer(cc.app);
    cc.attach(server);
    return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
        port: server.address().port,
        stop() {
            cc.close();
            server.closeAllConnections();
            return new Promise((r) => server.close(r));
        },
    })));
}

test('gjs sync engine: live sync, images, pins, deletes, offline queue, encrypted cache', { timeout: 150_000 }, async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'clipcloud-'));
    let srv = await startServer(join(tmp, 'data'));
    const port = srv.port;
    try {
        const child = spawn('gjs', ['-m', join(here, 'gjs-store-helper.js'), extDir, `http://127.0.0.1:${port}`, SECRET, join(tmp, 'clients')],
            { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr += d; });
        let result;
        for await (const line of createInterface({ input: child.stdout })) {
            if (line === 'PHASE1_DONE') {
                await srv.stop();
            } else if (line === 'QUEUED') {
                srv = await startServer(join(tmp, 'data'), port);
            } else if (line.startsWith('RESULT ')) {
                result = JSON.parse(line.slice(7));
            }
        }
        assert.ok(result, `gjs helper gave no result. stderr:\n${stderr}`);
        assert.equal(result.ok, true, `${result.error}\nstderr:\n${stderr}`);
    } finally {
        await srv.stop().catch(() => {});
        rmSync(tmp, { recursive: true, force: true });
    }
});
