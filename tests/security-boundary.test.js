const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
function load(file, chrome) {
    const context = vm.createContext({ chrome, console, Set, Number, Object, Array, Promise });
    const validationPath = path.join(root, 'validation-utils.js');
    if (fs.existsSync(validationPath)) {
        vm.runInContext(fs.readFileSync(validationPath, 'utf8'), context, { filename: 'validation-utils.js' });
    }
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
    return context;
}

(() => {
    const chrome = { runtime: { id: 'ext-id', getURL: (p) => `chrome-extension://ext-id/${p}` } };
    const bg = load('background-security.js', chrome).VVRadioBackgroundSecurity;
    assert.ok(bg);
    const tabSender = { id: 'ext-id', tab: { id: 1 }, frameId: 0, url: 'https://example.com/' };
    const optionsSender = { id: 'ext-id', url: 'chrome-extension://ext-id/options.html' };
    const captureSender = { id: 'ext-id', url: 'chrome-extension://ext-id/capture.html?cid=123' };
    const offscreenSender = { id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html' };

    const consent = { type: 'SET_READER_ENABLED', allowed: true };
    assert.equal(bg.validateRequest(consent, tabSender).ok, false);
    assert.equal(bg.validateRequest(consent, captureSender).ok, false);
    assert.equal(bg.validateRequest(consent, optionsSender).ok, true);
    assert.equal(bg.validateRequest({ ...consent, allowed: 'false' }, optionsSender).ok, false);
    const take = { type: 'TAKE_CAPTURE', captureId: '123' };
    assert.equal(bg.validateRequest(take, tabSender).ok, false);
    assert.equal(bg.validateRequest(take, captureSender).ok, true);
    assert.equal(bg.validateRequest({ ...take, captureId: '456' }, captureSender).ok, false);
    let result = bg.validateRequest({ type: 'GET_SPEAKERS' }, { id: 'other' });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /送信元/);

    result = bg.validateRequest({ type: 'GET_SPEAKERS' }, tabSender);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /設定画面/);
    assert.strictEqual(bg.validateRequest({ type: 'GET_SPEAKERS' }, optionsSender).ok, true);

    result = bg.validateRequest({ type: 'GENERATE_VOICE', text: 'a'.repeat(200001) }, tabSender);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /長すぎ/);
    assert.strictEqual(bg.validateRequest({ type: 'GENERATE_VOICE', text: '正常' }, captureSender).ok, true);

    assert.strictEqual(bg.validateRequest({
        type: 'CAPTURE_OCR_REGION', rect: { x: 0, y: 0, width: -1, height: 10 }, viewportWidth: 100
    }, tabSender).ok, false);
    assert.strictEqual(bg.validateRequest({
        type: 'CAPTURE_OCR_REGION', rect: { x: 0, y: 0, width: 10, height: 10 }, viewportWidth: 100
    }, tabSender).ok, true);

    assert.strictEqual(bg.validateRequest({ type: 'PLAYBACK_STARTED', target: 'background' }, tabSender).ok, false);
    assert.strictEqual(bg.validateRequest({ type: 'PLAYBACK_STARTED', target: 'background' }, offscreenSender).ok, true);
    assert.strictEqual(bg.validateRequest({ type: 'PLAYBACK_STARTED', target: 'background' },
        { ...offscreenSender, tab: tabSender.tab }).ok, false, 'an extension tab is not an Offscreen Document');
    const child = { ...tabSender, frameId: 3, documentId: 'child-document' };
    for (const type of ['PLAYBACK_PAGE_HIDDEN', 'PLAYBACK_PAGE_READY', 'TOGGLE_READING_REQUEST', 'PLAYBACK_STOP_FAILED', 'GET_PLAYBACK_STATE']) {
        assert.strictEqual(bg.validateRequest({ type, tabId: 2, frameId: 0 }, child).ok, false);
    }
    for (const type of ['GENERATE_VOICE', 'STOP_ALL']) {
        assert.strictEqual(bg.validateRequest({ type, text: '本文' }, { ...child, id: 'other' }).ok, false);
    }
    assert.strictEqual(bg.validateRequest({ type: 'PLAYBACK_PAGE_HIDDEN' },
        { ...tabSender, documentId: 'main-document' }).ok, true);
    assert.strictEqual(bg.validateRequest({ type: 'OCR_PROGRESS', target: 'background', tabId: 1, progress: Infinity }, offscreenSender).ok, false);
    assert.strictEqual(bg.validateRequest({ type: 'OCR_PROGRESS', target: 'background', tabId: 1, progress: 0.5 }, offscreenSender).ok, true);
    assert.strictEqual(bg.validateRequest({ type: 'OCR_COMPLETE', target: 'background', tabId: 1, error: {} }, offscreenSender).ok, false);
    assert.strictEqual(bg.validateRequest({ type: 'OCR_COMPLETE', target: 'background', tabId: 1, text: 'a', requestId: '7' }, offscreenSender).ok, false,
        'requestId は非負整数以外を拒否する');
    assert.strictEqual(bg.validateRequest({ type: 'OCR_COMPLETE', target: 'background', tabId: 1, text: 'a', requestId: 7 }, offscreenSender).ok, true);
    assert.strictEqual(bg.validateRequest({ type: 'OCR_COMPLETE', target: 'background', tabId: 1, text: 'a' }, offscreenSender).ok, true,
        'requestId 無しの完了通知も受け付ける');
    assert.strictEqual(bg.validateRequest({ type: 'PLAYBACK_ERROR', target: 'background', error: 'x'.repeat(2001) }, offscreenSender).ok, false);

    const off = load('offscreen-security.js', chrome).VVRadioOffscreenSecurity;
    assert.ok(off);
    result = off.validate({
        type: 'ENQUEUE_TEXTS', target: 'offscreen', texts: ['abc', '', 123],
        settings: { speakerId: -5, speedScale: 99, pitchScale: -99, volumeScale: NaN, injected: 'drop' }
    });
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(Array.from(result.message.texts), ['abc']);
    assert.strictEqual(result.message.settings.speakerId, 1);
    assert.strictEqual(result.message.settings.speedScale, 2);
    assert.strictEqual(result.message.settings.pitchScale, -0.15);
    assert.strictEqual(result.message.settings.volumeScale, 1);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.message.settings, 'injected'), false);
    assert.strictEqual(result.message.settings.synthesisMode, 'normal',
        'missing mode from old clients must keep the legacy synthesizer');
    assert.strictEqual(off.validate({
        type: 'ENQUEUE_TEXTS', texts: ['abc'], settings: { synthesisMode: 'auto' }
    }).message.settings.synthesisMode, 'auto',
    'streaming requires an explicit opt-in');
    assert.strictEqual(off.validate({
        type: 'ENQUEUE_TEXTS', texts: ['abc'], settings: { synthesisMode: 'unexpected' }
    }).message.settings.synthesisMode, 'normal',
    'malformed modes must not enable streaming');

    assert.strictEqual(off.validate({
        type: 'ENQUEUE_TEXTS', target: 'offscreen', texts: ['a'.repeat(200001)], settings: {}
    }).ok, false);
    assert.strictEqual(off.validate({
        type: 'OCR_RECOGNIZE', target: 'offscreen', dataUrl: 'javascript:alert(1)',
        rect: { x: 0, y: 0, width: 10, height: 10 }, viewportWidth: 100, tabId: 1
    }).ok, false);
    result = off.validate({
        type: 'OCR_RECOGNIZE', target: 'offscreen', dataUrl: 'data:image/png;base64,AAAA',
        rect: { x: 0, y: 0, width: 10, height: 10 }, viewportWidth: 100, tabId: 1, removeRuby: 1
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(result.message, 'removeRuby'), false,
        '廃止したルビ設定をOCRメッセージへ引き継がない');

    console.log('security message boundaries: PASSED');
})();
