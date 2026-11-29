// Run with: gjs -m gjs-crypto-helper.js <extensionDir> <setupCode> <encFromNode>
// Decrypts what Node sealed, then seals a reply and prints a JSON result.
import { programArgs as args } from 'system';

const [extDir, setupCode, encFromNode] = args;
const c = await import(`file://${extDir}/lib/crypto.js`);

const { serverUrl, pairSecret, key } = c.parseSetupCode(setupCode);
const fromNode = c.openJson(key, encFromNode);
const reply = c.sealJson(key, { text: `gjs saw: ${fromNode.text}` });

// Also produce a setup code from GJS so Node can check it parses there.
const fresh = c.generateKey();
const gjsCode = c.makeSetupCode({ serverUrl: 'https://example.test', pairSecret: 'abc', key: fresh });

let wrongKeyError = null;
try {
    c.openJson(c.generateKey(), encFromNode);
} catch (e) {
    wrongKeyError = e.message;
}

print(JSON.stringify({ serverUrl, pairSecret, fromNode, reply, gjsCode, freshKey: c.toBase64Url(fresh), wrongKeyError }));
