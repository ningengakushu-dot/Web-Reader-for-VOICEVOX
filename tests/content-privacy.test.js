const assert = require('assert');
const vm = require('vm');
const { readContentSource } = require('./content-source');

const source = readContentSource();
const listeners = new Map();
const createElement = () => ({
    id: '', style: { setProperty(key, value) { this[key] = value; } }, textContent: '', className: '', classList: { add() {}, remove() {} },
    appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
    addEventListener(type, fn) { listeners.set(type, fn); }, removeEventListener() {},
    attachShadow() { return createElement(); }, querySelector() { return createElement(); },
    offsetWidth: 16, offsetHeight: 16, offsetLeft: 0, offsetTop: 0
});
const documentMock = {
    body: createElement(), documentElement: createElement(), activeElement: null,
    createElement, getElementById() { return null; }, addEventListener() {}, removeEventListener() {},
    hasFocus() { return true; }
};
const windowMock = {
    self: 1, top: 1, innerWidth: 1280, innerHeight: 720,
    addEventListener() {}, removeEventListener() {}, getSelection() { return { toString: () => 'fallback' }; },
    open() { return null; }, requestAnimationFrame(fn) { fn(); }
};
windowMock.window = windowMock;
const chromeMock = {
    runtime: {
        id: 'abcdefghijklmnopabcdefghijklmnop', lastError: null, getURL: (p) => p,
        sendMessage(_message, callback) { if (callback) callback({ success: true, shouldShow: false }); },
        onMessage: { addListener() {} }
    },
    storage: {
        local: { get(_keys, callback) { callback({}); }, set() {} },
        onChanged: { addListener() {}, removeListener() {} }
    }
};
const context = vm.createContext({
    console, window: windowMock, document: documentMock, chrome: chromeMock,
    setTimeout, clearTimeout, requestAnimationFrame: (fn) => fn()
});
vm.runInContext(source, context, { filename: 'content-modules.js' });
const reader = context.window.__vvRadioReaderInstance;
assert.ok(reader);
reader.applyIndicatorStyle({ iconStyle: 'dot', dotColor: '#123456' });
assert.equal(reader.indicator.style['--dot-color'], '#123456');
reader.applyIndicatorStyle({ iconStyle: 'dot', dotColor: 'url(https://example.invalid)' });
assert.equal(reader.indicator.style['--dot-color'], '#3498db');
reader.applyIndicatorStyle({ iconStyle: 'character', dotColor: '#123456' });
assert.equal(reader.indicator.style['--dot-color'], '#3498db');

documentMock.activeElement = {
    tagName: 'INPUT', type: 'password', value: 'top-secret', selectionStart: 0, selectionEnd: 10
};
assert.strictEqual(reader.getSelectedText(), '', 'password input must never be returned');
let spoken = null;
reader.speakText = (text) => { spoken = text; };
reader.toggleReading();
assert.strictEqual(spoken, null, 'password input must never reach speech generation');

documentMock.activeElement = {
    tagName: 'INPUT', type: 'text', value: 'normal text', selectionStart: 0, selectionEnd: 6
};
assert.strictEqual(reader.getSelectedText(), 'normal', 'normal selected input text must remain supported');

console.log('content privacy boundaries: PASSED');
