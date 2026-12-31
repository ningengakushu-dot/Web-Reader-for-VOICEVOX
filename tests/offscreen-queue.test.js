const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'offscreen.js'), 'utf8');
let listener;
const loadedScripts = [];
let failedOnce = false;
let workerPools = 0;
const chrome = {
    runtime: {
        id: 'ext-id',
        getURL(file) { return `chrome-extension://ext-id/${file}`; },
        onMessage: { addListener(fn) { listener = fn; } },
        sendMessage() { return Promise.resolve(); }
    }
};
const context = vm.createContext({
    console, chrome, Audio: class {}, setTimeout, clearTimeout, Promise,
    URL: { createObjectURL: () => '', revokeObjectURL() {} },
    VOICEVOX_BASE_URL: '', VOICEVOX_FETCH_TIMEOUT_MS: 100, VOICEVOX_SYNTHESIS_TIMEOUT_MS: 100,
    OCR_WORKER_IDLE_RELEASE_MS: 1000, OCR_RECOGNIZE_TIMEOUT_MS: 1000,
    fetchWithTimeout: async () => ({ ok: true }), readJsonResponseWithLimit: async () => ({ accent_phrases: [] }),
    readBlobResponseWithLimit: async () => ({}),
    document: {
        createElement(tag) {
            assert.equal(tag, 'script');
            return { remove() {} };
        },
        head: {
            appendChild(script) {
                assert.match(script.src, /^chrome-extension:\/\/ext-id\//);
                loadedScripts.push(script.src.split('/').slice(3).join('/'));
                if (!failedOnce && script.src.endsWith('/tesseract-cache-config.js')) {
                    failedOnce = true;
                    script.onerror();
                } else {
                    script.onload();
                }
            }
        }
    },
    createOcrWorkerPool: () => {
        workerPools++;
        return { get: async () => ({}), terminate() {} };
    },
    createPrimaryOcrProgressTracker: () => ({ reset() {}, update: () => null }),
    recognizeWithOrientation: () => new Promise(() => {}),
    withOcrTimeout: (p) => p, cleanForSpeech: (s) => s, normalizeOcrText: (s) => s,
    cropToOcrCanvas: () => ({}), createImageBitmap: async () => ({ close() {}, width: 10, height: 10 }),
    fetch: async () => ({ blob: async () => ({}) })
});
vm.runInContext(source, context, { filename: 'offscreen.js' });
assert.strictEqual(typeof listener, 'function');

const sender = { id: 'ext-id' };
const send = (message) => new Promise((resolve) =>
    listener({ target: 'offscreen', ...message }, sender, resolve));
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

function request() {
    return send({
        type: 'OCR_RECOGNIZE', dataUrl: 'data:image/png;base64,AAAA',
        rect: { x: 0, y: 0, width: 10, height: 10 }, viewportWidth: 10, tabId: 1
    });
}

(async () => {
    await send({ type: 'STOP_AUDIO' });
    listener({ type: 'PREWARM_OCR', target: 'offscreen' }, { id: 'other' }, () => {});
    await nextTurn();
    assert.deepEqual(loadedScripts, [], '音声操作や拡張外からの要求ではOCR依存を読み込まない');
    assert.equal(workerPools, 0);

    assert.equal((await send({ type: 'PREWARM_OCR' })).success, true);
    await nextTurn();
    assert.deepEqual(loadedScripts, ['vendor/tesseract/tesseract.min.js', 'tesseract-cache-config.js']);
    assert.equal(workerPools, 0, 'スクリプトの読み込みが失敗した時点ではワーカーを作らない');

    const prewarm = send({ type: 'PREWARM_OCR' });
    const responses = await Promise.all([request(), request(), request(), request()]);
    assert.deepStrictEqual(responses.map((r) => r.success), [true, true, true, false]);
    assert.match(responses[3].error, /混み合/);
    assert.equal((await prewarm).success, true);
    await nextTurn();
    assert.deepEqual(loadedScripts, [
        'vendor/tesseract/tesseract.min.js', 'tesseract-cache-config.js',
        'tesseract-cache-config.js', 'ocr-image.js', 'ocr-layout.js', 'ocr-refine.js', 'ocr-common.js'
    ], '先読み・認識間で読み込みを共有し、失敗したスクリプトから依存順に再試行する');
    assert.equal(workerPools, 1);
    console.log('offscreen OCR queue limit and lazy loading: PASSED');
})().catch((error) => { console.error(error); process.exit(1); });
