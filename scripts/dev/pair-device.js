// gjs -m pair-device.js <extDir> <serverUrl> <pairSecret> <name> [setupCode]
// Pairs a device (first one: with the secret; others: pass a setup code) and writes credentials into $CLIPCLOUD_CONFIG_DIR. Prints the setup code.
import { programArgs as args } from 'system';
const [extDir, serverUrl, secret, name, code] = args;
const { Api } = await import(`file://${extDir}/lib/api.js`);
const c = await import(`file://${extDir}/lib/crypto.js`);
const { saveCredentials } = await import(`file://${extDir}/lib/credentials.js`);
const invite = code ? c.parseSetupCode(code) : null;
const key = invite?.key ?? c.generateKey();
const { device, token } = await new Api({ serverUrl }).pair(invite ? { invite: invite.invite, name } : { secret, name });
saveCredentials({ serverUrl, key, deviceId: device.id, deviceName: name, token });
const { invite: next } = await new Api({ serverUrl, token }).createInvite();
print(c.makeSetupCode({ serverUrl, invite: next, key }));
