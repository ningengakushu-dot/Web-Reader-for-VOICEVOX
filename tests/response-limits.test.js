const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'constants.js'), 'utf8');
const context = vm.createContext({
    console, fetch: async () => {}, AbortController, setTimeout, clearTimeout,
    Uint8Array, TextDecoder, Blob, JSON, Number, Math, Error
});
vm.runInContext(source, context, { filename: 'constants.js' });

async function assertRejectsWithoutWaiting(promise, expectedError) {
    let timer;
    try {
        await Promise.race([
            assert.rejects(promise, expectedError),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Response reader is waiting for cancellation')), 500);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

(async () => {
    let discarded = false;
    context.fetch = async (_url, options) => {
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.redirect, 'error');
        return new Response(new ReadableStream({
            cancel() {
                discarded = true;
                return new Promise(() => {});
            }
        }), { status: 503 });
    };
    const failed = await context.fetchWithTimeout('http://127.0.0.1:50021/version', {
        credentials: 'include', cache: 'force-cache', redirect: 'follow'
    }, 100);
    assert.equal(failed.status, 503);
    assert.ok(discarded);

    const ok = new Response(JSON.stringify({ value: 1 }), { headers: { 'content-type': 'application/json' } });
    const parsed = await context.readJsonResponseWithLimit(ok, 1024);
    assert.strictEqual(parsed.value, 1);

    let declaredCancelled = false;
    const declaredTooLarge = new Response(new ReadableStream({
        cancel() {
            declaredCancelled = true;
            return new Promise(() => {});
        }
    }), { headers: { 'content-length': '10000' } });
    await assertRejectsWithoutWaiting(context.readResponseBytesWithLimit(declaredTooLarge, 100), /大きすぎ/);

    let oversizedCancelled = false;
    const streamedTooLarge = new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(101)); },
        cancel() {
            oversizedCancelled = true;
            return new Promise(() => {});
        }
    }));
    await assertRejectsWithoutWaiting(context.readResponseBytesWithLimit(streamedTooLarge, 100), /大きすぎ/);
    assert.strictEqual(oversizedCancelled, true);
    assert.strictEqual(streamedTooLarge.body.locked, false);
    assert.strictEqual(declaredCancelled, true);
    assert.strictEqual(declaredTooLarge.body.locked, false);

    let cancelled = false;
    const stalled = new Response(new ReadableStream({
        pull() { return new Promise(() => {}); },
        cancel() {
            cancelled = true;
            return Promise.reject(new Error('Cancellation failed'));
        }
    }));
    await assert.rejects(() => context.readResponseBytesWithLimit(stalled, 100, 20), /完了しません/);
    assert.strictEqual(cancelled, true);
    assert.strictEqual(stalled.body.locked, false);

    const wavHeader = new Uint8Array([
        82, 73, 70, 70, 4, 0, 0, 0, 87, 65, 86, 69
    ]);
    const audio = await context.readBlobResponseWithLimit(new Response(wavHeader), 1024, 100);
    assert.strictEqual(audio.type, 'audio/wav');
    assert.deepStrictEqual(new Uint8Array(await audio.arrayBuffer()), wavHeader);

    const wav = Uint8Array.from([...wavHeader, 97, 255, 0, 10]);
    const fragmented = new Response(new ReadableStream({
        start(controller) {
            for (let i = 0; i < wav.length; i += 3) {
                controller.enqueue(wav.subarray(i, i + 3));
            }
            controller.close();
        }
    }));
    const fragmentedAudio = await context.readBlobResponseWithLimit(fragmented, wav.length, 100);
    assert.deepStrictEqual(new Uint8Array(await fragmentedAudio.arrayBuffer()), wav);

    for (const malformedPrefix of [
        [new Uint8Array([80, 75])],
        [wavHeader.subarray(0, 5), wavHeader.subarray(5, 8), new Uint8Array([87, 65, 88])]
    ]) {
        let pulls = 0;
        let malformedCancelled = false;
        const malformedAudio = new Response(new ReadableStream({
            pull(controller) {
                const chunk = malformedPrefix[pulls++];
                if (chunk) controller.enqueue(chunk);
                else return new Promise(() => {});
            },
            cancel() {
                malformedCancelled = true;
                return new Promise(() => {});
            }
        }, { highWaterMark: 0 }));
        await assertRejectsWithoutWaiting(
            context.readBlobResponseWithLimit(malformedAudio, 1024, 1000), /不正な音声/);
        assert.strictEqual(pulls, malformedPrefix.length);
        assert.strictEqual(malformedCancelled, true);
        assert.strictEqual(malformedAudio.body.locked, false);
    }

    const fallback = await context.readBlobResponseWithLimit({
        arrayBuffer: async () => wav.buffer
    }, wav.length, 100);
    assert.deepStrictEqual(new Uint8Array(await fallback.arrayBuffer()), wav);
    let fallbackCancelled = false;
    await assert.rejects(() => context.readBlobResponseWithLimit({
        arrayBuffer: () => new Promise(() => {}),
        body: { async cancel() { fallbackCancelled = true; } }
    }, wav.length, 20), /完了しません/);
    assert.strictEqual(fallbackCancelled, true);

    const oversizedAudio = new Response(wav, { headers: { 'content-length': '1' } });
    await assert.rejects(() => context.readBlobResponseWithLimit(
        oversizedAudio, wav.length - 1, 100), /大きすぎ/);
    const truncatedHeader = new Response(wavHeader.subarray(0, 11));
    await assert.rejects(() => context.readBlobResponseWithLimit(
        truncatedHeader, wav.length, 100), /不正な音声/);
    await assert.rejects(() => context.readBlobResponseWithLimit(
        new Response('not audio'), 1024, 100), /不正な音声/);

    console.log('VOICEVOX response limits: PASSED');
})().catch((error) => { console.error(error); process.exit(1); });
