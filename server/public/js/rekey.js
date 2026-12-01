// Changing the sync key. The phone app carries an identical copy (a test checks it).
//
// Every item is re-encrypted here and staged on the server, which then swaps all of
// them at once, signs out every other device and gives this one a new token.
// `prepare` must store the new key and token durably: after a crash or a lost
// response they are the only way to read the history again.
//
// remote: { start(), item(id), blob(id), stage(id, body), commit(token), check(token) }
//   calls throw errors with a `status`; check() returns whether the server knows that token.
// crypto: { open, seal, toBase64, fromBase64 }
export async function changeKey({ remote, crypto, oldKey, newKey, newToken, prepare, onProgress = () => {} }) {
    const { open, seal, toBase64, fromBase64 } = crypto;
    const gone = (e) => { if (e.status === 404) return null; throw e; };

    async function reseal({ id, hasBlob }) {
        const record = await remote.item(id).catch(gone);
        if (!record) return; // deleted meanwhile
        let enc;
        try {
            enc = open(oldKey, fromBase64(record.item.enc));
        } catch { // sealed with a key we don't have: leave it alone
            await remote.stage(id, { keep: true }).catch(gone);
            return;
        }
        const body = { enc: toBase64(seal(newKey, enc)) };
        if (hasBlob) {
            const blob = await remote.blob(id).catch(gone);
            if (!blob) return;
            body.blob = toBase64(seal(newKey, open(oldKey, blob)));
        }
        await remote.stage(id, body).catch(gone);
    }

    let { items } = await remote.start();
    let done = 0;
    let total = items.length;
    prepare();
    for (let round = 0; round < 50; round++) {
        for (const ref of items) {
            onProgress(done, total);
            await reseal(ref);
            done++;
        }
        let result;
        try {
            result = await remote.commit(newToken);
        } catch (e) {
            // The answer may have been lost after the server made the change.
            if (await remote.check(newToken)) return;
            throw e;
        }
        if (result.done) return;
        items = result.missing; // copied while we were working
        total += items.length;
    }
    throw new Error('new copies kept arriving. Try again');
}
