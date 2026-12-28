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

function specimen(cols, { open, broken, side, single, tight } = {}) {
    const width = cols * 92 + 21, height = tight ? 101 : 161;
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
    for (const y of [0, 32, 100]) rect(10, top + y, cols * 92 + 1, 1);
    for (let i = 0; i <= cols; i++) {
        const x = 10 + i * 92;
        if (!open || i) rect(x, top, 1, broken && i === 1 ? 50 : 101);
        if (i === cols) break;
        rect(x + 6, top + 8, 26, 14);
        rect(x + 6, top + 40, 74, 14);
        if (!single && !i) rect(x + 6, top + 64, 44, 14);
    }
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
