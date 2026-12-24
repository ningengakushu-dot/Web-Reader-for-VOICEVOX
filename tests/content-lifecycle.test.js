const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readContentSource } = require('./content-source');

const source = readContentSource();

function listenerRegistry() {
    const byType = new Map();
    return {
        add(type, fn) {
            if (!byType.has(type)) byType.set(type, new Set());
            byType.get(type).add(fn);
        },
        remove(type, fn) { byType.get(type)?.delete(fn); },
        count(type) { return byType.get(type)?.size || 0; },
        first(type) { return [...(byType.get(type) || [])][0]; }
    };
}

const documentListeners = listenerRegistry();
const windowListeners = listenerRegistry();
const runtimeListeners = new Set();
const storageListeners = new Set();

const createElement = () => ({
    id: '', style: {}, textContent: '', className: '', hidden: false, disabled: false,
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
    addEventListener() {}, removeEventListener() {}, attachShadow() { return createElement(); },
    querySelector() { return createElement(); }, focus() {},
    offsetWidth: 16, offsetHeight: 16, offsetLeft: 0, offsetTop: 0
});
const documentMock = {
    body: createElement(), documentElement: createElement(), activeElement: null,
    createElement, getElementById() { return null; },
    addEventListener(type, fn) { documentListeners.add(type, fn); },
    removeEventListener(type, fn) { documentListeners.remove(type, fn); },
    hasFocus() { return true; }
};
const windowMock = {
    self: {}, top: {}, innerWidth: 1280, innerHeight: 720,
    addEventListener(type, fn) { windowListeners.add(type, fn); },
    removeEventListener(type, fn) { windowListeners.remove(type, fn); },
    getSelection() { return { toString: () => '' }; },
    open() { return null; }, requestAnimationFrame(fn) { fn(); }
};
windowMock.window = windowMock;

const chromeMock = {
    runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop', lastError: null, getURL: (p) => p,
        sendMessage(_message, callback) { callback?.({ success: true, shouldShow: false }); },
        onMessage: {
            addListener(fn) { runtimeListeners.add(fn); },
            removeListener(fn) { runtimeListeners.delete(fn); }
        }
    },
    storage: {
        local: { get(_keys, callback) { callback({}); }, set() {}, remove() {} },
        onChanged: {
            addListener(fn) { storageListeners.add(fn); },
            removeListener(fn) { storageListeners.delete(fn); }
        }
    }
};
const context = vm.createContext({
    console, window: windowMock, document: documentMock, chrome: chromeMock,
    setTimeout, clearTimeout, requestAnimationFrame: (fn) => fn()
});

vm.runInContext(source, context, { filename: 'content-modules.js' });
const first = context.window.__vvRadioReaderInstance;
assert.ok(first);
assert.equal(runtimeListeners.size, 1);
assert.equal(windowListeners.count('keydown'), 0);
assert.equal(windowListeners.count('pageshow'), 1);

// 1.2.1 で開いたタブには、旧 document リスナーが残る。対象の操作だけ到達前に扱う。
assert.equal(documentListeners.count('keydown'), 0);
// 生きている content script へ再注入しても、インスタンスやリスナーを増やさない。
vm.runInContext(source, context, { filename: 'content-modules.js#reinjected' });
assert.strictEqual(context.window.__vvRadioReaderInstance, first);
assert.equal(runtimeListeners.size, 1);
assert.equal(windowListeners.count('keydown'), 0);
assert.equal(windowListeners.count('pageshow'), 1);

// 応答の順序を制御し、音声処理とは独立してページ内の通知を検証する。
first.isTopFrame = true;
const sendMessage = chromeMock.runtime.sendMessage;
const pending = [];
const notices = [];
chromeMock.runtime.sendMessage = (message, callback) => {
    if (message.type === 'TOGGLE_PAUSE') pending.push(callback);
    else sendMessage(message, callback);
};
const showToast = first.showOcrToast.bind(first);
first.showOcrToast = text => {
    notices.push(text);
    showToast(text);
};
first.scheduleOcrToastDismiss = () => {};
function pauseRequest() {
    first.runIconAction('pause');
    assert.equal(pending.length, 1);
    return pending.shift();
}
const paused = { success: true, paused: true };
const stopped = pauseRequest();
first.messageListener({ type: 'PLAYBACK_STOPPED' });
stopped(paused);
assert.deepEqual(notices, [], '停止後に一時停止の通知を出さない');

const earlier = pauseRequest();
pauseRequest()({ success: true, paused: false });
earlier(paused);
assert.deepEqual(notices, ['読み上げを再開しました。']);
notices.length = 0;
for (const change of [
    () => first.messageListener({ type: 'PLAYBACK_STARTED' }),
    () => first.messageListener({ type: 'PLAYBACK_ENDED' }),
    () => { first.startOcrSelection(); first.removeOcrOverlay(); },
    () => first.speakText('次の選択'),
    () => first.requestToggleReading(),
    () => windowListeners.first('pageshow')({ persisted: true })
]) {
    const reply = pauseRequest();
    change();
    chromeMock.runtime.lastError = { message: 'channel closed' };
    reply();
    chromeMock.runtime.lastError = null;
    assert.deepEqual(notices, []);
}
const beforeProgress = pauseRequest();
first.showOcrToast('文字認識中...');
beforeProgress(paused);
assert.deepEqual(notices, ['文字認識中...']);
notices.length = 0;
pauseRequest()(paused);
pauseRequest()({ success: false });
assert.deepEqual(notices, ['読み上げを一時停止しました。', 'このタブに操作できる読み上げがありません。']);
const staleReply = pauseRequest();
chromeMock.runtime.sendMessage = sendMessage;

// stale インスタンスなら古いリスナーを外したうえで新しいインスタンスへ置き換える。
first.active = false;
vm.runInContext(source, context, { filename: 'content-modules.js#stale-replaced' });
const second = context.window.__vvRadioReaderInstance;
assert.notStrictEqual(second, first);
staleReply(paused);
assert.equal(notices.length, 2);
assert.equal(runtimeListeners.size, 1);
assert.equal(windowListeners.count('keydown'), 0);
assert.equal(windowListeners.count('pageshow'), 1);

// bfcache 復帰時は「再生中」のローカル状態を必ず待機へ戻す。
let uiState = null;
let toastRemoved = 0;
second.isPlaying = true;
second.updateUIState = (state) => { uiState = state; };
second.removeOcrToast = () => { toastRemoved++; };
windowListeners.first('pageshow')({ persisted: true });
assert.equal(second.isPlaying, false);
assert.equal(uiState, 'idle');
assert.equal(toastRemoved, 1);

let dragCleanupCount = 0;
second.indicatorDragCleanup = () => { dragCleanupCount++; };
second.deactivate();
assert.equal(dragCleanupCount, 1, '再注入前にドラッグの捕捉・監視を解放する');
assert.equal(second.indicatorDragCleanup, null);
assert.equal(runtimeListeners.size, 0);
assert.equal(windowListeners.count('keydown'), 0);
assert.equal(windowListeners.count('pageshow'), 0);

console.log('content lifecycle contract: PASSED');
