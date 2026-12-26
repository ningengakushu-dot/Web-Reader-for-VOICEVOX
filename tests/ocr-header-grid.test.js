const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const context = vm.createContext({
    document: { createElement: () => ({ getContext: () => ({ fillRect() {}, drawImage() {} }) }) }
});
for (const name of ["ocr-image.js", "ocr-refine.js", "ocr-common.js", "background-speech.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", name), "utf8"), context);
}
const { findOcrGrid, recognizeOcrGrid, gridSpeechText, splitText } = context;

function specimen({ crossed, missing, side } = {}) {
    const width = 420, height = 256;
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    function paint(x, y, w, h, gray = 40) {
        for (let j = y; j < y + h; j++) {
            for (let i = x; i < x + w; i++) {
                const p = (j * width + i) * 4;
                data.fill(gray, p, p + 3);
            }
        }
    }
    paint(20, 4, 60, 10);
    paint(20, 22, 310, 10);
    for (let x = 10; x <= 410; x += 100) paint(x, 40, 1, 32, 210);
    for (let y = 80; y <= 212; y += 44) {
        if (!missing || y !== 124) paint(10, y, 401, 1, 245);
    }
    for (let x = 20; x < 410; x += 100) {
        paint(x, 50, 48, 10);
        for (let y = 88; y < height; y += 44) paint(x, y, 45, 10);
    }
    paint(120, 105, 28, 10);
    if (crossed) paint(98, 132, 30, 8);
    if (side) paint(414, 90, 5, 12);
    return { width, height, getContext: () => ({ getImageData: () => ({ data }) }) };
}

(async () => {
    for (const option of ["crossed", "missing", "side"]) {
        assert.equal(findOcrGrid(specimen({ [option]: true })), null, option);
    }
    const grid = findOcrGrid(specimen());
    assert.equal(grid.titleCount, 2);
    assert.equal(grid.boxes.length, 22);
    assert.equal(grid.boxes[7].bands.length, 2);
    const body = ["名称", "会場", "時間", "料金", "講演", "中央", "公民館", "午前", "無料",
        ...Array.from({ length: 12 }, (_, i) => "項目" + i)];
    const queries = [["案内", "今年の行事一覧です。"], body];
    function worker(mode) {
        let calls = 0;
        return { recognize: async () => {
            const lines = queries[calls++].map((text, i) => ({
                text, confidence: mode === "low" || i === 0 ? 0 : 90,
                bbox: { y0: 20 + 36 * i, y1: 30 + 36 * i }
            }));
            if (mode === "shift") lines[0].bbox = lines[1].bbox;
            if (mode === "lost") lines.pop();
            return { data: { confidence: 82, blocks: [{ paragraphs: [{ lines }] }] } };
        } };
    }
    const gray = { width: 420 };
    const result = await recognizeOcrGrid(grid, gray, worker());
    assert.deepEqual(Array.from(splitText(gridSpeechText(result.cells))), [
        ...queries[0], "名称", "会場", "時間", "料金", "講演", "中央公民館", "午前", "無料", ...body.slice(9)
    ]);
    for (const mode of ["low", "shift", "lost"]) {
        assert.equal(await recognizeOcrGrid(grid, gray, worker(mode)), null);
    }
    assert.equal(await recognizeOcrGrid(grid, gray, worker(), { remaining: 1, deadline: Infinity }), null);
    console.log("header grid reading: passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
