// gjs -m pair-device.js <extDir> <serverUrl> <pairSecret> <name> [setupCode]
// Pairs a device and writes credentials into $CLIPCLOUD_CONFIG_DIR. Prints the setup code.
import { programArgs as args } from 'system';
const [extDir, serverUrl, secret, name, code] = args;
const { Api } = await import(`file://${extDir}/lib/api.js`);
const c = await import(`file://${extDir}/lib/crypto.js`);
const { saveCredentials } = await import(`file://${extDir}/lib/credentials.js`);
const key = code ? c.parseSetupCode(code).key : c.generateKey();
const { device, token } = await new Api({ serverUrl }).pair({ secret, name });
saveCredentials({ serverUrl, pairSecret: secret, key, deviceId: device.id, deviceName: name, token });
print(c.makeSetupCode({ serverUrl, pairSecret: secret, key }));
