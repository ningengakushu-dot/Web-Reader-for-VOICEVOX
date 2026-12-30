const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function createHarness(initialSession = {}, { rejectEnqueue = false, beforeOffscreenReply, consent } = {}) {
    let readerEnabled;
    let paused = false;
    const badges = new Map();
    const titles = new Map();
    let onMessage;
    const sessionData = { ...initialSession };
    const tabMessages = [];
    const offscreenMessages = [];
    const local = {
        get(keys, callback) {
            if (keys.includes('readerEnabled')) return Promise.resolve({ readerEnabled, readerConsentVersion: consent });
            const value = Array.isArray(keys)
                ? Object.fromEntries(keys.map((key) => [key, undefined]))
                : { ...keys };
            if (callback) { callback(value); return; }
            return Promise.resolve(value);
        },
        set(value, callback) {
            if (value.readerEnabled != null) readerEnabled = value.readerEnabled;
            callback?.(); return Promise.resolve();
        },
        remove(_key, callback) { callback?.(); return Promise.resolve(); }
    };
    const session = {
        get(key) { return Promise.resolve(key in sessionData ? { [key]: sessionData[key] } : {}); },
        set(value) { Object.assign(sessionData, value); return Promise.resolve(); },
        remove(key) { delete sessionData[key]; return Promise.resolve(); }
    };
    const chrome = {
        runtime: {
            id: 'ext-id', lastError: null,
            getURL: (p) => `chrome-extension://ext-id/${p}`,
            getContexts: () => Promise.resolve([{ contextType: 'OFFSCREEN_DOCUMENT' }]),
            async sendMessage(message) {
                if (message.target === 'offscreen') offscreenMessages.push(message);
                if (beforeOffscreenReply) await beforeOffscreenReply(message);
                if (message.type === 'TOGGLE_PAUSE_AUDIO') return { success: true, paused: (paused = !paused) };
                if (rejectEnqueue && message.type === 'ENQUEUE_TEXTS') {
                    return Promise.resolve({ success: false, error: 'injected enqueue failure' });
                }
                return Promise.resolve({ success: true });
            },
            onInstalled: { addListener() {} },
            onMessage: { addListener(fn) { onMessage = fn; } },
            openOptionsPage: () => Promise.resolve()
        },
        scripting: { executeScript: () => Promise.resolve() },
        storage: { local, session },
        contextMenus: {
            removeAll(cb) { cb?.(); }, create(_value, cb) { cb?.(); }, onClicked: { addListener() {} }
        },
        action: {
            onClicked: { addListener() {} }, setBadgeBackgroundColor() {}, setBadgeTextColor() {}, setBadgeText({ tabId, text }) { badges.set(tabId, text); },
            setTitle({ tabId, title }) { titles.set(tabId, title); }
        },
        commands: { onCommand: { addListener() {} } },
        tabs: {
            sendMessage(tabId, message) { tabMessages.push({ tabId, message }); return Promise.resolve(); },
            query: () => Promise.resolve([]), create: () => Promise.resolve(),
            captureVisibleTab: () => Promise.resolve('data:image/png;base64,AA=='),
            onRemoved: { addListener() {} }, onUpdated: { addListener() {} }
        },
        offscreen: { createDocument: async () => {}, closeDocument: async () => offscreenMessages.push({ type: 'CLOSED' }) }
    };
    const context = vm.createContext({
        console, chrome, crypto: require('node:crypto'), setTimeout, clearTimeout, Promise, Date, Math,
        VOICEVOX_BASE_URL: 'http://127.0.0.1:50021', VOICEVOX_FETCH_TIMEOUT_MS: 15000,
        SETTING_DEFAULTS: {
            speakerId: 1, speedScale: 1, pitchScale: 0, intonationScale: 1,
            volumeScale: 1, pauseLengthScale: 1
        },
        CAPTURE_STORAGE_KEY: 'capture', CAPTURE_MAX_DATAURL_LENGTH: 8 * 1024 * 1024,
        PLAYBACK_TAB_STORAGE_KEY: 'playback',
        fetch: async () => { throw new Error('unused'); },
        OffscreenCanvas: function() {}, createImageBitmap: async () => ({}), btoa: () => ''
    });
    context.importScripts = (...files) => {
        for (const file of files) {
            vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), context, { filename: file });
        }
    };
    vm.runInContext(fs.readFileSync(path.join(root, 'background-entry.js'), 'utf8'), context,
        { filename: 'background-entry.js' });
    assert.equal(typeof onMessage, 'function');
    const send = (message, sender) => new Promise((resolve) => {
        const keepOpen = onMessage(message, sender, resolve);
        if (keepOpen !== true) resolve(undefined);
    });
    return { badges, titles, send, sessionData, tabMessages, offscreenMessages };
}

(async () => {
    {
        const tab = { id: 'ext-id', tab: { id: 8 }, frameId: 0, documentId: 'doc' };
        const source = { id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html' };
        let h = createHarness();
        const event = async (type, requestId) => {
            await h.send({ type, target: 'background', requestId }, source);
            await new Promise(resolve => setImmediate(resolve));
        };
        await h.send({ type: 'BEGIN_REGION' }, tab);
        assert.equal(h.badges.get(8), '•');
        await h.send({ type: 'CANCEL_REGION' }, tab);
        assert.equal(h.badges.get(8), '');
        await h.send({ type: 'GENERATE_VOICE', text: 'テスト。' }, tab);
        assert.match(h.titles.get(8), /読み上げ準備中/);
        const id = h.sessionData.vv_playback_tab_id.requestId;
        await event('PLAYBACK_STARTED', id);
        assert.equal(h.badges.get(8), '▶');
        assert.match(h.titles.get(8), /読み上げ中/);
        h = createHarness(h.sessionData);
        await h.send({ type: 'TOGGLE_PAUSE' }, tab);
        assert.equal(h.badges.get(8), 'Ⅱ');
        assert.match(h.titles.get(8), /一時停止中/);
        await event('PLAYBACK_ENDED', 'stale');
        assert.equal(h.badges.get(8), 'Ⅱ');
        await h.send({ type: 'TOGGLE_PAUSE' }, tab);
        assert.equal(h.badges.get(8), '▶');
        await event('PLAYBACK_ENDED', id);
        assert.equal(h.badges.get(8), '');
        assert.doesNotMatch(h.titles.get(8), /読み上げ中/);

        await h.send({ type: 'GENERATE_VOICE', text: '再読。' }, tab);
        await h.send({ type: 'PLAYBACK_PAGE_HIDDEN' }, tab);
        assert.equal(h.badges.get(8), '');
    }
    // Service Worker のメモリが消えていても、storage.session の再生宛先を復元して通知する。
    {
        const h = createHarness({ vv_playback_tab_id: 42 });
        await h.send({ type: 'PLAYBACK_ENDED', target: 'background' }, {
            id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html'
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.ok(h.tabMessages.some(({ tabId, message }) =>
            tabId === 42 && message.type === 'PLAYBACK_ENDED' && message.target === 'tab'),
        'storage.session から復元したタブへ再生終了を転送する');
    }

    // 別タブへ読み上げを切り替えると、旧タブへ停止を通知してから宛先を保存する。
    {
        const h = createHarness({ vv_playback_tab_id: 7 });
        const response = await h.send({ type: 'GENERATE_VOICE', text: '次のタブ。' },
            { id: 'ext-id', tab: { id: 8 } });
        assert.equal(response.success, true);
        assert.equal(h.sessionData.vv_playback_tab_id.tabId, 8);
        assert.equal(h.badges.get(7), '');
        assert.equal(h.badges.get(8), '•');
        assert.ok(h.tabMessages.some(({ tabId, message }) =>
            tabId === 7 && message.type === 'PLAYBACK_STOPPED'),
        '旧再生タブへ停止通知を送る');
        assert.deepEqual(h.offscreenMessages.map((message) => message.type), ['STOP_AUDIO', 'ENQUEUE_TEXTS']);
        assert.deepEqual(h.tabMessages.filter(({ message }) => message.type === 'PLAYBACK_PREPARING')
            .map(({ tabId }) => tabId), [8], 'preparation is only announced to the requesting tab');
    }

    {
        const h = createHarness({}, { rejectEnqueue: true });
        const response = await h.send({ type: 'GENERATE_VOICE', text: '受付に失敗する文。' },
            { id: 'ext-id', tab: { id: 8 } });
        assert.equal(response.success, false);
        assert.deepEqual(h.tabMessages.map(({ message }) => message.type),
            ['PLAYBACK_PREPARING', 'PLAYBACK_START_FAILED'], 'failed enqueue must clear preparation');
    }

    {
        let releaseOldStop;
        let oldStopStarted;
        const blocked = new Promise(resolve => { oldStopStarted = resolve; });
        const h = createHarness({ vv_playback_tab_id: 8 }, {
            beforeOffscreenReply(message) {
                if (message.type === 'STOP_AUDIO' && !releaseOldStop) {
                    return new Promise(resolve => {
                        releaseOldStop = resolve;
                        oldStopStarted();
                    });
                }
            }
        });
        const sender = { id: 'ext-id', tab: { id: 8 } };
        const first = h.send({ type: 'GENERATE_VOICE', text: '取り消す文。' }, sender);
        await blocked;
        await h.send({ type: 'PLAYBACK_STOPPED', target: 'background' }, {
            id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html'
        });
        assert.deepEqual(h.tabMessages.map(({ message }) => message.type), ['PLAYBACK_PREPARING'],
            'old playback stop must preserve the preparing state');

        const stop = h.send({ type: 'STOP_ALL' }, sender);
        const next = h.send({ type: 'GENERATE_VOICE', text: '再開する文。' }, sender);
        releaseOldStop();
        assert.equal((await first).cancelled, true);
        assert.equal((await stop).success, true);
        assert.equal((await next).success, true);
        assert.deepEqual(h.offscreenMessages.filter(m => m.type === 'ENQUEUE_TEXTS')
            .map(m => m.texts.join('')), ['再開する文。'], 'only the new start reaches Offscreen');
        assert.deepEqual(h.tabMessages.map(({ message }) => message.type),
            ['PLAYBACK_PREPARING', 'PLAYBACK_STOPPING', 'PLAYBACK_PREPARING'], 'old stop must preserve the restarted request');
    }

    {
        const h = createHarness();
        const content = { id: 'ext-id', tab: { id: 7 } };
        const offscreen = { id: 'ext-id', url: 'chrome-extension://ext-id/offscreen.html' };
        await h.send({ type: 'GENERATE_VOICE', text: '先に再生する文。' }, content);
        const oldId = h.sessionData.vv_playback_tab_id.requestId;
        const stop = h.send({ type: 'STOP_ALL' }, content);
        const restart = h.send({ type: 'GENERATE_VOICE', text: '停止直後の再生。' }, content);
        assert.equal((await stop).success, true);
        assert.equal((await restart).success, true);
        const newId = h.sessionData.vv_playback_tab_id.requestId;
        assert.notEqual(oldId, newId);
        h.tabMessages.length = 0;
        await h.send({ type: 'PLAYBACK_ENDED', target: 'background', requestId: oldId }, offscreen);
        await h.send({ type: 'PLAYBACK_ERROR', target: 'background', requestId: oldId,
            terminal: true, error: '旧要求の通知' }, offscreen);
        await h.send({ type: 'PLAYBACK_STARTED', target: 'background', requestId: newId }, offscreen);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(h.tabMessages.map(({ message }) => [message.type, message.requestId]),
            [['PLAYBACK_STARTED', newId]], 'late events from a stopped request cannot change the restarted request');
        assert.equal(h.sessionData.vv_playback_tab_id.requestId, newId);
        await h.send({ type: 'PLAYBACK_ENDED', target: 'background', requestId: newId }, offscreen);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.equal(h.sessionData.vv_playback_tab_id, undefined, 'natural completion releases the tab owner');
    }

    {
        const h = createHarness({}, { consent: 0 });
        const tab = { id: 'ext-id', tab: { id: 19 }, frameId: 0, documentId: 'd1' };
        const options = { id: 'ext-id', url: 'chrome-extension://ext-id/options.html' };
        const speak = () => h.send({ type: 'GENERATE_VOICE', text: '設定の確認' }, tab);
        const choose = allowed => h.send({ type: 'SET_READER_ENABLED', allowed }, options);
        assert.equal((await speak()).success, false);
        assert.equal((await h.send({ type: 'BEGIN_REGION' }, tab)).success, false);
        assert.equal(h.offscreenMessages.length, 0);
        assert.equal((await choose(true)).success, true);
        assert.equal((await speak()).success, true);
        const pending = await h.send({ type: 'BEGIN_REGION' }, tab);
        assert.equal(pending.success, true);
        h.sessionData.vv_ocr_capture = { captureId: 'unread' };
        assert.equal((await choose(false)).success, true);
        assert.equal(h.offscreenMessages.at(-1).type, 'CLOSED');
        assert.equal(h.sessionData.vv_playback_tab_id, undefined);
        assert.equal(h.sessionData.vv_ocr_capture, undefined);
        assert.equal(h.sessionData.pendingRegionOcr, undefined);
        assert.equal((await speak()).success, false);
        await choose(true);
        const stale = await h.send({ type: 'GENERATE_VOICE', regionId: pending.regionId, text: '旧範囲' }, tab);
        assert.equal(stale.cancelled, true);
        assert.equal(h.offscreenMessages.filter(m => m.type === 'ENQUEUE_TEXTS').length, 1);
    }
    console.log('background state contract: PASSED');
})().catch((error) => { console.error(error); process.exit(1); });
