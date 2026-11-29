import { createServer } from 'node:http';
import { createClipCloud } from './app.js';

const int = (name, fallback) => {
    const v = process.env[name];
    if (v === undefined || v === '') return fallback;
    const n = Number.parseInt(v, 10);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
    return n;
};

const config = {
    pairSecret: process.env.PAIR_SECRET,
    dataDir: process.env.DATA_DIR || './data',
    maxItems: int('MAX_ITEMS', 500),
    maxDays: int('MAX_DAYS', 30),
    maxTextBytes: int('MAX_TEXT_BYTES', 1_048_576),
    maxImageBytes: int('MAX_IMAGE_BYTES', 10_485_760),
    trustProxy: process.env.TRUST_PROXY ? (Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY) : false,
};
const port = int('PORT', 8787);
const host = process.env.HOST || '0.0.0.0';

const cc = createClipCloud(config);
const server = createServer(cc.app);
cc.attach(server);
server.listen(port, host, () => {
    console.log(`clipcloud listening on ${host}:${port} (keep ${config.maxItems} items / ${config.maxDays} days, pinned forever)`);
});

const shutdown = () => {
    server.close();
    cc.close();
    process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
