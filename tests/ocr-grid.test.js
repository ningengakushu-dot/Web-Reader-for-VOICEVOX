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

function crop(source, x, y, right, bottom) {
    const width = right - x, height = bottom - y;
    const input = source.getContext().getImageData().data;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let j = 0; j < height; j++) {
        const start = ((y + j) * source.width + x) * 4;
        data.set(input.subarray(start, start + width * 4), j * width * 4);
    }
    return { width, height, getContext: () => ({ getImageData: () => ({ data }) }) };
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
    const sheet = specimen(6, dense);
    const corners = specimen(3, { tight: true });
    for (const x of [10, 286]) corners.getContext().getImageData().data.fill(255, x * 4, x * 4 + 4);
    assert.equal(findOcrGrid(corners).boxes.length, 6);
    const clippedTitle = specimen(3);
    const outside = specimen(3, dense);
    const data = outside.getContext().getImageData().data;
    for (let y = 134; y < 141; y++) data.fill(0, y * outside.width * 4, (y * outside.width + 6) * 4);
    assert.equal(findOcrGrid(crop(outside, 0, 0, 290, 141)), null);
    assert.equal(findOcrGrid(crop(clippedTitle, 0, 14, 280, 127)).boxes.length, 6);
    assert.equal(findOcrGrid(crop(clippedTitle, 0, 0, 280, 127)).boxes.length, 7);
    assert.equal(findOcrGrid(crop(sheet, 105, 34, 376, 130)).boxes.length, 6);
    assert.equal(findOcrGrid(crop(sheet, 0, 0, 280, 95)).boxes.length, 6);
    for (const x of [0, 10, 12]) for (const y of [0, 1, 3]) {
        for (const right of [280, 287, 291]) for (const bottom of [128, 133, 138]) {
            const result = findOcrGrid(crop(sheet, x, y, right, bottom));
            const expected = Array.from({ length: 9 }, (_, i) => [
                16 + (i % 3) * 92 - x, [8, 40, 108][Math.floor(i / 3)] - y, i === 3 ? 2 : 1
            ]);
            assert.deepEqual(Array.from(result?.boxes ?? [], b =>
                [b.bands[0].x0, b.bands[0].y0, b.bands.length]), expected, [x, y, right, bottom].join());
        }
    }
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
