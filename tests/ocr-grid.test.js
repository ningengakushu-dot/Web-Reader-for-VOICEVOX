const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = ["ocr-image.js", "ocr-refine.js", "ocr-common.js"]
    .map(name => fs.readFileSync(path.join(__dirname, "..", name), "utf8")).join("\n");
const context = vm.createContext({
    document: { createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }) }) }
});
vm.runInContext(source, context);
const { findOcrGrid, recognizeOcrGrid, gridSpeechText } = context;

// 図だけ・説明が片方しかない・対応しない文字がある場合には、
// 一部の語だけを成功結果として返さない。
function iconRow(mode) {
    const width = 420, height = 166;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    function fill(x, y, w, h, color = [24, 24, 24]) {
        for (let j = y; j < y + h; j++) {
            for (let i = x; i < x + w; i++) pixels.set(color, 4 * (j * width + i));
        }
    }
    for (const x of [90, 330]) {
        fill(x - 60, 36, 120, 3, [10, 90, 220]);
        fill(x - 25, 49, 50, 47, mode === "badge" ? [0, 85, 120] : undefined);
        if (mode === "badge" && x === 330) fill(x - 13, 12, 26, 27);
        fill(x - 22, 52, 44, 41, [255, 255, 255]);
        if (mode === "empty" || (mode === "missing" && x === 330)) continue;
        fill(x - 31, 110, 62, 16);
        fill(x - 23, 132, 46, 16);
    }
    if (mode === "extra") fill(160, 112, 54, 16);
    if (mode === "title") fill(175, 8, 70, 16);
    return { width, height, getContext: () => ({ getImageData: () => ({ data: pixels }) }) };
}
for (const mode of ["empty", "missing", "extra"]) assert.equal(findOcrGrid(iconRow(mode)), null);
assert.deepEqual(Array.from(findOcrGrid(iconRow("badge")).boxes,
    box => Array.from(box.bands, b => b.x0)), [[59, 67], [299, 307]]);
assert.deepEqual(Array.from(findOcrGrid(iconRow("title")).boxes,
    box => Array.from(box.bands, b => b.x0)), [[175], [59, 67], [299, 307]]);

function specimen(cols, { open, broken, side, single, tight, dense, gap = 0 } = {}) {
    const width = cols * 92 + 21, height = dense ? 433 : tight ? 101 : 161;
    const top = tight ? 0 : 30;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    function rect(x, y, w, h) {
        for (let j = y; j < y + h; j++) {
            for (let i = x; i < x + w; i++) {
                const p = (width * j + i) * 4;
                pixels[p] = pixels[p + 1] = pixels[p + 2] = 65;
            }
        }
    }
    if (!tight) {
        rect(18, 5, 56, 12);
        rect(22, 140, 38, 12);
    }
    const rows = dense ? [0, 32, 100, 132, 200, 232, 300, 332, 400, 432] : [0, 32, 100];
    for (const y of rows) rect(10, top + y, cols * 92 + 1, 1);
    for (let i = 0; i <= cols; i++) {
        const x = 10 + i * 92;
        if (!open || i) rect(x, top, 1, broken && i === 1 ? 50 : rows.at(-1) + 1);
        if (i === cols) break;
        for (const y of rows.slice(0, -1)) {
            rect(x + 6, top + y + 8, 26, 14);
            if (!single && !i && y === 32) rect(x + 6, top + 64, 44, 14);
        }
    }
    if (dense) rect(101, 0, 1, 32);
    const mid = (rows.at(-1) * width + Math.floor(width / 2)) * 4;
    pixels.fill(255, mid, mid + gap * 4);
    if (side) rect(1, top + 10, 6, 18);
    return { width, height, getContext: () => ({ getImageData: () => ({ data: pixels }) }) };
}

(async () => {
    const evidence = {};
    const open = findOcrGrid(specimen(2, { open: true }), evidence);
    assert.deepEqual(Array.from(open.boxes, box => box.bands.length), [1, 1, 1, 2, 1, 1]);
    assert.equal(findOcrGrid(specimen(3, { open: true, tight: true })).boxes.length, 6);
    assert.equal(findOcrGrid(specimen(2, { open: true, side: true })), null);
    assert.equal(findOcrGrid(specimen(2, { open: true, single: true })), null);
    assert.equal(evidence.openTable, true);
    const invalid = {};
    assert.equal(findOcrGrid(specimen(2, { broken: true }), invalid), null);
    assert.equal(invalid.openTable, undefined);
    assert.equal(findOcrGrid(specimen(2, { side: true })), null);
    assert.equal(findOcrGrid(specimen(2, { single: true })), null);
    assert.equal(findOcrGrid(specimen(4, { tight: true })).boxes.length, 8);
    const dense = { tight: true, dense: true };
    const boxes = findOcrGrid(specimen(6, { ...dense, gap: 1 })).boxes;
    assert.equal(boxes.length, 54);
    assert.equal(boxes[0].bands[0].x1, 42);
    for (const [i, box] of boxes.entries()) {
        assert.equal(box.bands[0].x0, 16 + (i % 6) * 92);
        assert.equal(box.bands[0].y0, Math.floor(i / 12) * 100 + (i % 12 < 6 ? 8 : 40));
    }
    assert.equal(findOcrGrid(specimen(6, { ...dense, gap: 2 })), null);
    assert.equal(findOcrGrid(specimen(33, { tight: true })), null);
    const grid = findOcrGrid(specimen(2));
    assert.deepEqual(Array.from(grid.boxes, box => box.bands.length), [1, 1, 1, 2, 1, 1]);
    const text = ["開催予定", "会場", "時間", "北地区の", "公民館", "午前九時", "以上です。"];
    const lines = text.map((value, i) => ({ text: value, confidence: 90,
        bbox: { y0: 20 + i * 36, y1: 30 + i * 36 } }));
    let calls = 0;
    const worker = { recognize: async () => {
        calls++;
        return { data: { confidence: 92, blocks: [{ paragraphs: [{ lines }] }] } };
    } };
    const result = await recognizeOcrGrid(grid, {}, worker);
    assert.equal(calls, 1);
    assert.equal(gridSpeechText(result.cells), "開催予定\n会場\n時間\n北地区の公民館\n午前九時\n以上です。");
    assert.equal(gridSpeechText(["・月曜の\n受付\n・火曜の受付", "予約制"]), "・月曜の受付、・火曜の受付\n予約制");
    assert.equal(await recognizeOcrGrid(grid, {}, worker, { remaining: 0 }), null);
    assert.equal(calls, 1);
    lines[1].bbox = lines[0].bbox;
    assert.equal(await recognizeOcrGrid(grid, {}, worker), null);
    lines.pop();
    assert.equal(await recognizeOcrGrid(grid, {}, worker), null);
    console.log("OCR grid reading: passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
