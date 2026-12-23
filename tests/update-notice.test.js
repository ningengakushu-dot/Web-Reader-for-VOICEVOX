const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { CONTENT_MODULE_FILES, readContentSource } = require('./content-source');

console.log('=== Web Reader for VOICEVOX - お知らせ機能実ソース自動検証テスト ===\n');

const projectRoot = path.join(__dirname, '..');
const backgroundPath = path.join(projectRoot, 'background.js');

// 1. ソースコードの存在確認
assert.strictEqual(fs.existsSync(backgroundPath), true, 'background.js 互換バンドルが存在すること');
for (const file of CONTENT_MODULE_FILES) {
    assert.strictEqual(fs.existsSync(path.join(projectRoot, file)), true, `${file} が存在すること`);
}

// --- モック Storage クラス ---
class MockStorage {
    constructor() {
        this.data = {};
        this.shouldFail = false;
    }
    get(keys, cb) {
        setImmediate(() => {
            if (this.shouldFail) {
                global.chromeMock.runtime.lastError = { message: 'Storage Failure' };
                cb({});
                global.chromeMock.runtime.lastError = null;
            } else {
                const res = {};
                keys.forEach(k => res[k] = this.data[k]);
                cb(res);
            }
        });
    }
    set(obj, cb) {
        setImmediate(() => {
            if (this.shouldFail) {
                global.chromeMock.runtime.lastError = { message: 'Storage Write Failure' };
                cb && cb();
                global.chromeMock.runtime.lastError = null;
            } else {
                Object.assign(this.data, obj);
                cb && cb();
            }
        });
    }
    remove(key, cb) {
        setImmediate(() => {
            delete this.data[key];
            cb && cb();
        });
    }
}

// ==========================================
// 2. background.js 実ソースコードの実行検証
// ==========================================
console.log('[Test 1] background.js 実ソースのロジック・非同期直列化検証...');

const backgroundSource = fs.readFileSync(backgroundPath, 'utf8');

const bgChromeMock = {
    runtime: {
        lastError: null,
        onInstalled: { addListener: (fn) => { bgContext.__onInstalledListener = fn; } },
        onMessage: { addListener: (fn) => { bgContext.__onMessageListener = fn; } },
        getURL: (p) => p
    },
    action: { onClicked: { addListener: () => {} } },
    commands: { onCommand: { addListener: () => {} } },
    scripting: { executeScript: () => Promise.resolve() },
    tabs: {
        sendMessage: () => Promise.resolve(),
        query: () => Promise.resolve([]),
        onRemoved: { addListener: () => {} },
        onUpdated: { addListener: () => {} }
    },
    contextMenus: {
        removeAll: (cb) => cb && cb(),
        create: () => {},
        onClicked: { addListener: () => {} }
    },
    storage: { local: new MockStorage() }
};

global.chromeMock = bgChromeMock;

const bgContext = vm.createContext({
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setImmediate: setImmediate,
    Promise: Promise,
    importScripts: () => {},
    chrome: bgChromeMock,
    VOICEVOX_BASE_URL: 'http://127.0.0.1:50021',
    VOICEVOX_FETCH_TIMEOUT_MS: 5000,
    OCR_MENU_ID: 'ocr-menu'
});

// background.js を VM 上で実行
vm.runInContext(backgroundSource, bgContext);

assert.strictEqual(typeof bgContext.__onInstalledListener, 'function', 'onInstalled リスナーが登録されていること');
assert.strictEqual(typeof bgContext.__onMessageListener, 'function', 'onMessage リスナーが登録されていること');

// --- 2-1. install / update の条件判定テスト ---
bgChromeMock.storage.local.data = {};
bgChromeMock.storage.local.data.ocrRemoveRuby = true;
bgContext.__onInstalledListener({ reason: "install" });

setImmediate(() => {
    assert.strictEqual(bgChromeMock.storage.local.data.update_notice_pending, undefined, 'install では update_notice_pending が設定されないこと');
    assert.strictEqual(bgChromeMock.storage.local.data.ocrRemoveRuby, undefined,
        '廃止したルビ設定をローカルストレージから削除すること');
    console.log(' -> PASSED: install では表示対象にならない');

    let injections = 0;
    bgChromeMock.tabs.query = async () => [{ id: 1 }];
    bgChromeMock.scripting.executeScript = async () => { injections++; };
    Object.assign(bgChromeMock.storage.local.data, { update_notice_pending: true, speakerId: 3 });
    bgContext.__onInstalledListener({ reason: "update", previousVersion: "1.2.1" });
    setImmediate(() => {
        assert.strictEqual(injections, 1, '既存タブへの再注入を維持');
        assert.deepStrictEqual(bgChromeMock.storage.local.data, { speakerId: 3 });
        assert.doesNotMatch(readContentSource(), /CLAIM_UPDATE_NOTICE|showUpdateNoticeModal/);
        assert.doesNotMatch(backgroundSource, /CLAIM_UPDATE_NOTICE/);
        console.log('update without a popup: PASSED');
    });
});
