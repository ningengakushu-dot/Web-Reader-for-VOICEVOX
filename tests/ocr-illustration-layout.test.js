const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = ["ocr-image.js", "ocr-refine.js", "ocr-common.js"]
    .map(name => fs.readFileSync(path.join(__dirname, "..", name), "utf8")).join("\n");
const context = vm.createContext({
    Tesseract: { PSM: { SINGLE_LINE: "line", SINGLE_WORD: "word", SINGLE_BLOCK: "block" } }
});
vm.runInContext(source + "\n;globalThis.test = { findOcrIllustrationLayout, recognizeOcrIllustration };", context);
// Only the raster-to-Tesseract adapter is substituted. The layout is inferred
// from pixels and the crop coordinates must still select the intended line.
vm.runInContext("eraseOcrIllustrationOutlines = canvas => canvas;\n"
    + "cropOcrIllustrationText = (canvas, box, background, scale) => ({ box, scale });", context);
const { findOcrIllustrationLayout, recognizeOcrIllustration } = context.test;

function specimen({ zoom = 1, inset = 0, small = false, onlyDrawing = false, body = false, labelOnly = false } = {}) {
    // Three different line drawings. The rasterizer keeps this test
    // independent of OS fonts and screenshot files.
    const width = Math.round((small ? 100 : 460) * zoom) + inset * 2;
    const height = Math.round((small ? 120 : 246) * zoom) + inset * 2;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    const xAt = x => Math.round(x * zoom) + inset;
    const yAt = y => Math.round(y * zoom) + inset;
    function rect(x, y, w, h, value = 24) {
        for (let py = yAt(y); py < yAt(y + h); py++) {
            for (let px = xAt(x); px < xAt(x + w); px++) {
                const i = (py * width + px) * 4;
                pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
            }
        }
    }
    function outline(x, y, w, h, stroke = 2) {
        rect(x, y, w, stroke);
        rect(x, y + h - stroke, w, stroke);
        rect(x, y, stroke, h);
        rect(x + w - stroke, y, stroke, h);
    }
    function glyphs(x, y, n, value) {
        for (let i = 0; i < n; i++) {
            rect(x + i * 15, y, 10, 2, value);
            rect(x + i * 15 + 3, y + 2, 2, 12, value);
            rect(x + i * 15 + 3, y + 10, 9, 2, value);
        }
    }
    function drawing(x, y, type) {
        outline(x - 25, y, 50, 52);
        if (type === 0) {
            outline(x - 13, y + 9, 26, 27, 3);
            rect(x - 17, y + 40, 35, 4);
        } else if (type === 1) {
            rect(x - 17, y + 11, 34, 2);
            rect(x - 17, y + 21, 25, 2);
            rect(x - 17, y + 31, 31, 2);
        } else {
            rect(x - 11, y + 7, 3, 37);
            rect(x + 9, y + 7, 3, 37);
            rect(x - 23, y + 12, 45, 3);
        }
    }

    const labels = small ? ["受付"] : ["受付", "地図", "乗り場"];
    const targets = [];
    if (!small) {
        outline(13, 40, 434, 167);
        rect(16, 44, 428, 39, 48);
        glyphs(179, 55, 7, 255);
        targets.push([222, 62, "館内の案内"]);
    }
    for (const [i, label] of labels.entries()) {
        const x = small ? 50 : 90 + i * 140;
        if (!labelOnly) drawing(x, small ? 9 : 99, i);
        if (!onlyDrawing) {
            const y = small ? 80 : 171;
            glyphs(x - 13, y, 2);
            targets.push([x, y + 7, label]);
        }
    }
    if (body) {
        glyphs(16, 14, 22);
        glyphs(16, 224, 24);
        targets.push([180, 20, "開館時刻は九時です。"], [190, 230, "出口は右側にあります。"]);
    }
    return {
        canvas: { width, height, getContext: () => ({ getImageData: () => ({ data: pixels }) }) },
        targets: targets.map(([x, y, text]) => [xAt(x), yAt(y), text])
    };
}

const primary = { text: "図の誤読", confidence: 36, blocks: [] };
function workerFor(targets, { missing, fail, drawingText = "", drawingConfidence = 0, readCaption } = {}) {
    const calls = [];
    const modes = [];
    return {
        calls, modes,
        setParameters: async ({ tessedit_pageseg_mode }) => { modes.push(tessedit_pageseg_mode); },
        recognize: async ({ box, scale }) => {
            calls.push({ box, scale });
            if (fail) throw new Error("test OCR failure");
            const hits = targets.filter(([x, y]) => x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1);
            assert.ok(hits.length <= 1, "Each caption must have its own crop");
            const match = hits[0]?.[2];
            return { data: match && match !== missing
                ? readCaption?.(match, scale) ?? { text: match, confidence: 96 }
                : { text: drawingText, confidence: drawingConfidence } };
        }
    };
}

async function assertReads(options, expected, reads) {
    const { canvas, targets } = specimen(options);
    const layout = findOcrIllustrationLayout(canvas);
    assert.ok(layout, "The drawing must be located from pixels");
    const worker = workerFor(targets);
    const result = await recognizeOcrIllustration(layout, canvas, primary, worker);
    assert.equal(result?.text, expected);
    assert.equal(worker.calls.length, reads);
    assert.equal(worker.modes.at(-1), "block", "Restore the horizontal worker for the next selection");
}

async function checkCallouts() {
    const width = 600, height = 160;
    const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
    function rect(x, y, w, h, shade) {
        for (let row = y; row < y + h; row++) {
            for (let col = x; col < x + w; col++) {
                const p = (row * width + col) * 4;
                pixels[p] = pixels[p + 1] = pixels[p + 2] = shade;
            }
        }
    }
    // A shared outline bridges both the heading and three offset boxes.
    rect(555, 10, 3, 130, 32);
    rect(20, 80, 552, 2, 32);
    for (let i = 0; i < 6; i++) rect(20 + 13 * i, 12, 9, 13, 35);
    for (const [index, y] of [51, 40, 46].entries()) {
        const x = 12 + index * 196;
        rect(x, y, 175, 64, 42 + index * 24);
        for (const top of [y + 12, y + 36]) {
            for (let col = 0; col < 7; col++) rect(x + 15 + col * 18, top, 10, 14, 245);
        }
    }
    const canvas = { width, height, getContext: () => ({ getImageData: () => ({ data: pixels }) }) };
    const layout = findOcrIllustrationLayout(canvas);
    assert.equal(layout?.callouts, true);
    const raw = { blocks: [{ paragraphs: [{ lines: [
        { text: "日程です。", confidence: 93, bbox: { x0: 20, y0: 12, x1: 96, y1: 25 } },
        { text: "横断した誤読", confidence: 98, bbox: { x0: 22, y0: 56, x1: 538, y1: 75 } },
        { text: "断片", confidence: 18, bbox: { x0: 16, y0: 118, x1: 60, y1: 140 } }
    ] }] }] };
    const worker = workerFor([]);
    const texts = ["集合は\n朝です。", "開始は\n昼です。", "解散は\n夕方です。"];
    worker.recognize = async ({ box }) => {
        const text = texts[Math.floor(box.x0 / 196)];
        const lines = text.split("\n").map(text => ({ text, words: [] }));
        return { data: { text, confidence: 94, blocks: [{ paragraphs: [{ lines }] }] } };
    };
    const result = await recognizeOcrIllustration(layout, canvas, raw, worker);
    assert.equal(context.normalizeOcrText(result.text), "日程です。集合は朝です。開始は昼です。解散は夕方です。");
    assert.deepEqual(worker.modes, ["block", "block", "block", "block"]);
}

(async () => {
    await checkCallouts();
    // Six wide lines fit at native scale, but a 2x crop would exceed the
    // area limit. Neither the illustration nor a crossing OCR line is text.
    const bands = Array.from({ length: 6 }, (_, i) => ({
        x0: 10, x1: 950, y0: 10 + 40 * i, y1: 30 + 40 * i
    }));
    const lines = bands.map((bbox, i) => ({ bbox, text: "本文" + i, confidence: 94 }));
    const large = { bands, banners: [], panels: [], callouts: true };
    const raw = { blocks: [{ paragraphs: [{ lines }] }] };
    const bodyWorker = workerFor([]);
    const body = await recognizeOcrIllustration(large, {}, raw, bodyWorker);
    assert.equal(body.text, lines.map(line => line.text).join("\n"));
    assert.equal(bodyWorker.calls.length, 0);
    lines[2].bbox = { ...bands[2], y1: 350 };
    let nativeReads = 0;
    bodyWorker.recognize = async ({ scale }) => {
        assert.equal(scale, 1);
        nativeReads++;
        return { data: { text: "", confidence: 0 } };
    };
    assert.equal(await recognizeOcrIllustration(large, {}, raw, bodyWorker), null);
    assert.equal(nativeReads, 1);
    const panel = "館内の案内\n\n受付、地図、乗り場";
    await assertReads({}, panel, 4);
    await assertReads({ zoom: 0.8, inset: 17 }, panel, 4);
    await assertReads({ zoom: 1.25, inset: 25 }, panel, 4);
    await assertReads({ small: true }, "受付", 1);
    await assertReads({ small: true, onlyDrawing: true }, "", 1);
    await assertReads({ body: true }, "開館時刻は九時です。\n\n" + panel + "\n\n出口は右側にあります。", 6);
    assert.equal(findOcrIllustrationLayout(specimen({ small: true, labelOnly: true }).canvas), null,
        "An isolated text line uses the normal OCR path");

    const { canvas, targets } = specimen({ small: true });
    const layout = findOcrIllustrationLayout(canvas);
    const badRead = workerFor(targets, { missing: "受付" });
    assert.equal(await recognizeOcrIllustration(layout, canvas, primary, badRead), null,
        "A failed label read must keep the original result available");
    assert.equal(badRead.calls.length, 2);
    const zoomRead = workerFor(targets, {
        readCaption: (text, scale) => ({
            text: scale === 3 ? "受付け" : text,
            confidence: scale === 1 ? 92 : 83
        })
    });
    assert.equal((await recognizeOcrIllustration(layout, canvas, primary, zoomRead)).text, "受付");
    assert.deepEqual(zoomRead.calls.map(call => call.scale), [2, 1]);
    const failure = workerFor(targets, { fail: true });
    await assert.rejects(recognizeOcrIllustration(layout, canvas, primary, failure), /test OCR failure/);
    assert.equal(failure.modes.at(-1), "block");

    const glyph = specimen({ small: true, onlyDrawing: true });
    const glyphLayout = findOcrIllustrationLayout(glyph.canvas);
    const confirmedGlyph = { text: "回", confidence: 88,
        blocks: [{ paragraphs: [{ lines: [{ text: "回", confidence: 88 }] }] }] };
    const worker = workerFor([]);
    assert.equal(await recognizeOcrIllustration(glyphLayout, glyph.canvas, confirmedGlyph, worker), null,
        "A credible text reading is kept even when its ink has an outline");
    assert.equal(worker.calls.length, 0);
    const strayFragment = workerFor([], { drawingText: "《の", drawingConfidence: 78 });
    assert.equal((await recognizeOcrIllustration(glyphLayout, glyph.canvas, primary, strayFragment)).text, "");
    const mixedWorker = workerFor(targets);
    context.createOcrWorkerPool = () => ({ get: async () => mixedWorker });
    context.createPrimaryOcrProgressTracker = () => ({});
    context.sample = canvas;
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "offscreen-ocr.js"), "utf8")
        + "\ncropToOcrCanvas = () => sample; toGrayscale = c => c;", context);
    const rect = { x: 0, y: 0, width: 100, height: 120 };
    const mixed = { parts: ["担当者です。", "次の説明です。"], images: [{ rect }],
        fallback: "担当者です。\n次の説明です。" };
    assert.equal(await context.readMixedRegion(canvas, rect, 1, mixed, context.createOcrWorkerPool().get), "担当者です。\n受付\n次の説明です。");
    assert.equal(context.joinMixedRegion(["担当者です。", "受付\n説明"], ["受付"]), "担当者です。\n受付\n説明");
    context.sample = glyph.canvas;
    assert.equal(await context.readMixedRegion(canvas, rect, 1, mixed, context.createOcrWorkerPool().get), mixed.fallback);
    assert.equal(mixedWorker.calls.length, 1, "No speculative OCR for an unlabelled drawing");
    const findGrid = context.findOcrGrid;
    const recognize = context.recognizeWithOrientation;
    context.findOcrGrid = (_, evidence) => { evidence.openTable = true; return null; };
    context.recognizeWithOrientation = async image => {
        assert.equal(image, context.sample);
        return { text: "会場と時刻" };
    };
    assert.equal(await context.readMixedRegion(canvas, rect, 1, mixed, context.createOcrWorkerPool().get),
        "担当者です。\n会場と時刻\n次の説明です。");
    const recognizeTable = context.recognizeOcrGrid;
    context.findOcrGrid = (_, evidence) => { evidence.openTable = true; return { boxes: [] }; };
    context.recognizeOcrGrid = async () => null;
    assert.equal(await context.readMixedRegion(canvas, rect, 1, mixed, context.createOcrWorkerPool().get),
        "担当者です。\n会場と時刻\n次の説明です。");
    context.recognizeOcrGrid = recognizeTable;
    context.findOcrGrid = findGrid;
    context.recognizeWithOrientation = recognize;
    // 表の検査自体が失敗した場合、画像の抜けた前後の本文だけで成功にしない。
    for (const isOcrTimeout of [false, true]) {
        let result, terminated = 0;
        const scope = vm.createContext({
            console: { error() {} }, OCR_RECOGNIZE_TIMEOUT_MS: 100, OCR_WORKER_IDLE_RELEASE_MS: 100,
            fetch: async () => ({ blob: async () => ({}) }),
            createImageBitmap: async () => ({ width: 100, height: 120, close() {} }),
            cropToOcrCanvas: () => canvas, withOcrTimeout: p => p,
            notifyBackground: (_, payload) => { result = payload; },
            setTimeout: () => 1, clearTimeout() {}
        });
        vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "offscreen-ocr.js"), "utf8"), scope);
        scope.getOcrRuntime = async () => ({
            progress: { reset() {} }, workers: { terminate() { terminated++; } }
        });
        scope.readMixedRegion = async () => { throw Object.assign(new Error("probe failed"), { isOcrTimeout }); };
        await scope.recognizeRegion({ rect, viewportWidth: 100, mixed: { ...mixed, gridOnly: true } });
        assert.match(result.error ?? "", /probe failed/);
        assert.equal(terminated, Number(isOcrTimeout));
    }
    const budget = { remaining: 1, deadline: Infinity };
    await recognizeOcrIllustration(layout, canvas, primary, mixedWorker, budget);
    assert.equal(await recognizeOcrIllustration(layout, canvas, primary, mixedWorker, budget), null);
    assert.equal(mixedWorker.calls.length, 2, "Multiple images share one recognition budget");
    console.log("OCR illustration layout checks passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
