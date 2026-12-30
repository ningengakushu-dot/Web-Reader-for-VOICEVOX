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

function specimen({ crossed, missing, side, extended, tall } = {}) {
    const width = 420, height = tall ? 344 : 256;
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
    for (let y = 80; y <= height - 44; y += 44) {
        if (!missing || y !== 124) paint(10, y, 401, 1, extended && y === 124 ? 100 : 245);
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
    // 表題を外し、左3列を下罫線の直後まで、または最終行まで囲む。
    function partial(options, bottom = 218) {
        const source = specimen(options);
        const src = source.getContext().getImageData().data;
        const width = 320, height = bottom - 34;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let y = 0; y < height; y++) {
            const offset = (y + 34) * source.width * 4;
            data.set(src.subarray(offset, offset + width * 4), y * width * 4);
        }
        return findOcrGrid({ width, height, getContext: () => ({ getImageData: () => ({ data }) }) });
    }
    for (const bottom of [218, 254]) {
        const part = partial({}, bottom);
        assert.equal(part?.boxes.length, bottom === 218 ? 12 : 15);
        assert.equal(part.titleCount, 0);
        assert.equal(part.boxes[4].bands.length, 2);
    }
    const selected = partial({ extended: true, tall: true }, 305);
    assert.equal(selected.boxes.length, 18);
    assert.deepEqual(Array.from(selected.boxes, box => box.bands[0].x0),
        Array.from({ length: 6 }, () => [20, 120, 220]).flat());
    assert.equal(partial({ crossed: true }), null);
    assert.equal(partial({ missing: true }), null);
    assert.equal(partial({}, 227), null);
    // 見出しの上下が切れ、外側の縦線が選択から外れる場合もある。
    function tight({ left = 14, right = 307, bottom = 129, crossed = false, blank = false } = {}) {
        const source = specimen({ extended: true });
        const src = source.getContext().getImageData().data;
        const width = right - left, height = bottom - 42;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let y = 0; y < height; y++) {
            const offset = ((y + 42) * source.width + left) * 4;
            data.set(src.subarray(offset, offset + width * 4), y * width * 4);
            if (crossed && y > 45 && y < 55) data[(y * width + 110 - left) * 4 + 1] = 0;
            if (blank && y > 45) data.fill(255, (y * width + 180) * 4, (y + 1) * width * 4);
        }
        return findOcrGrid({ width, height, getContext: () => ({ getImageData: () => ({ data }) }) });
    }
    for (const bounds of [{}, { left: 5 }, { right: 318 }, { left: 5, right: 318 }]) {
        const grid = tight(bounds);
        assert.equal(grid?.boxes.length, 6);
        assert.equal(grid.boxes[4].bands.length, 2);
    }
    assert.equal(tight({ bottom: 172 })?.boxes.length, 9);
    assert.equal(tight({ blank: true }), null);
    assert.equal(tight({ crossed: true }), null);
    // 見出しのない選択は、揃った空白と折り返しが全行の位置から確認できる場合だけ。
    function bodyOnly(crossed) {
        const source = specimen({ tall: true, crossed });
        const data = source.getContext().getImageData().data.subarray(83 * 420 * 4);
        return findOcrGrid({ width: 420, height: 344 - 83, getContext: () => ({ getImageData: () => ({ data }) }) });
    }
    assert.equal(bodyOnly(false)?.boxes.length, 24);
    assert.equal(bodyOnly(true), null);

    // 見出しなしの1行。折返しと縦中央の単行を同じベースラインで読むと混線する。
    function singleRow({ rules = true, aligned = true, offCenter = false, extra = false,
        split = true, crossed = false, height = 52, omit = "", wrapLast = false, tall = false } = {}) {
        const width = 460;
        const data = new Uint8ClampedArray(width * height * 4).fill(255);
        function paint(x, y, w, h, gray = 50) {
            for (let j = y; j < y + h; j++) {
                for (let i = x; i < x + w; i++) {
                    const p = (j * width + i) * 4;
                    data.fill(gray, p, p + 3);
                }
            }
        }
        if (rules) {
            paint(0, 6, width, 1);
            paint(0, 46, width, 2);
        }
        if (omit !== "left") paint(12, tall ? 12 : offCenter ? 12 : 20, 50, tall ? 29 : 12);
        paint(120, split ? 12 : 20, 240, 12);
        if (split) paint(aligned ? 121 : 162, 29, 75, 12);
        if (omit !== "right") paint(395, 20, 48, 12);
        if (crossed) paint(358, 16, 40, 8);
        if (extra) paint(120, 49, 32, 3);
        if (wrapLast) {
            paint(395, 12, 48, 29, 255);
            paint(395, 12, 48, 12);
            paint(395, 29, 40, 12);
        }
        return findOcrGrid({ width, height, getContext: () => ({ getImageData: () => ({ data }) }) });
    }
    for (const bounds of [{}, { rules: false }, { height: 66 }]) {
        const row = singleRow(bounds);
        assert.deepEqual(Array.from(row?.boxes ?? [], b => b.bands.length), [1, 2, 1]);
    }
    assert.deepEqual(Array.from(singleRow({ wrapLast: true }).boxes, b => b.bands.length), [1, 2, 2]);
    for (const omit of ["left", "right"]) {
        assert.deepEqual(Array.from(singleRow({ omit })?.boxes ?? [], b => b.bands.length),
            omit === "left" ? [2, 1] : [1, 2]);
        assert.equal(singleRow({ omit, aligned: false }), null);
    }
    for (const bad of [{ tall: true }, { aligned: false }, { offCenter: true }, { extra: true }, { split: false }, { crossed: true }]) {
        assert.equal(singleRow(bad), null, JSON.stringify(bad));
    }
    // 見出しと本文のコンテナは別々の余白を持つ。
    const settings = (titleX) => {
        const mask = new Uint8Array(540 * 162);
        for (const [x, y, w, h] of [[titleX, 15, 87, 20], [24, 81, 152, 20],
            [24, 113, 85, 19], [473, 97, 43, 20]]) {
            for (let j = y; j < y + h; j++) mask.fill(1, j * 540 + x, j * 540 + x + w);
        }
        return context.findSingleGridRow(mask, 540, 162);
    };
    assert.deepEqual(Array.from(settings(20)?.boxes ?? [], b => b.bands.length), [1, 2, 1]);
    assert.equal(settings(230), null);
    // 枠の外の注記を捨てない。片方向の矢印だけを読み順の根拠にする。
    const width = 240, mask = new Uint8Array(width * 64);
    const rect = (x, y, w, h) => {
        for (let j = y; j < y + h; j++) mask.fill(1, j * width + x, j * width + x + w);
    };
    for (const x of [0, 160]) {
        rect(x, 0, 80, 1);
        rect(x, 63, 80, 1);
        rect(x, 0, 1, 64);
        rect(x + 79, 0, 1, 64);
        rect(x + 10, 25, 50, 12);
    }
    rect(90, 32, 60, 1);
    const linked = () => context.findLinkedBoxes(mask, width, { x0: 0, x1: width, y0: 0, y1: 64 });
    assert.equal(linked(), null);
    for (let i = 1; i <= 8; i++) {
        rect(90 + i, 32 - i, 2, 1);
        rect(90 + i, 32 + i, 2, 1);
    }
    assert.deepEqual(Array.from(linked(), b => b.bands[0].x0), [170, 10]);
    rect(110, 7, 20, 10);
    assert.equal(linked(), null);
    // 分岐の合流点は一度だけ読む。注記や向きの曖昧な線、閉路では推測しない。
    const diagram = (edges, note = false, clip = 0) => {
        const pixels = new Uint8Array(180 * 180);
        const dot = (x, y) => { pixels[y * 180 + x] = 1; };
        const point = i => [25 + (i % 2) * 130, 25 + (i >> 1) * 130];
        for (let i = 0; i < 4; i++) {
            const [x, y] = point(i);
            for (let v = -20; v <= 20; v++) {
                for (let u = -20; u <= 20; u++) {
                    if (Math.max(Math.abs(u), Math.abs(v)) === 20 || (Math.abs(u) < 11 && Math.abs(v) < 6)) dot(x + u, y + v);
                }
            }
        }
        for (const [a, b, kind] of edges) {
            const [x, y] = point(a), [endX, endY] = point(b);
            const dx = Math.sign(endX - x), dy = Math.sign(endY - y);
            const draw = (u, v) => dot(x + dx * u + dy * v, y + dy * u + dx * v);
            for (let u = 26; u <= 104; u++) draw(u, 0);
            for (let v = -8; v <= 8; v++) draw(kind === "bar" ? 104 : 104 - Math.abs(v), v);
        }
        if (note) dot(90, 90);
        // 正方形や横長に切れた縦軸でも、選択端と枠中心の位置は変わらない。
        if (clip) {
            for (let y = 51; y < 51 + clip; y++) for (let x = 153; x <= 156; x++) dot(x, y);
            return context.findFlowDiagram(pixels.slice(0, 180 * (51 + clip)), 180, 51 + clip);
        }
        return context.findFlowDiagram(pixels, 180, 180);
    };
    for (let clip = 1; clip <= 5; clip++) {
        assert.deepEqual(Array.from(diagram([[1, 0]], false, clip)?.boxes ?? [], b => b.bands[0].x0), [145, 15]);
    }
    const fork = [[0, 1], [0, 2], [1, 3], [2, 3]];
    assert.deepEqual(Array.from(diagram(fork).boxes, b => [b.bands[0].x0, b.bands[0].y0]),
        [[15, 20], [145, 20], [15, 150], [145, 150]]);
    assert.equal(diagram(fork, true), null);
    assert.equal(diagram([[0, 1], [1, 3], [3, 2], [2, 0]]), null);
    assert.equal(diagram([[0, 1], [2, 3]]), null);
    assert.equal(diagram([[0, 1, "bar"], ...fork.slice(1)]), null);

    // 大画像用の検査でも、縮小後の座標と認識に使う画像を同じ実体に保つ。
    const large = specimen();
    const document = context.document;
    let source;
    context.document = { createElement() {
        const ctx = { drawImage() {}, getImageData() {
            const data = new Uint8ClampedArray(source.width * source.height * 4).fill(255);
            const original = large.getContext().getImageData().data;
            for (let y = 0; y < source.height; y++) {
                const sy = Math.floor(y * large.height / source.height);
                for (let x = 0; x < source.width; x++) {
                    const sx = Math.floor(x * large.width / source.width);
                    const gray = original[(sy * large.width + sx) * 4];
                    const i = (y * source.width + x) * 4;
                    data.fill(gray, i, i + 3);
                }
            }
            return { data };
        } };
        source = { getContext: () => ctx };
        return source;
    } };
    const enlarged = findOcrGrid({ width: 2000, height: 600 });
    assert.ok(source.width * source.height <= 900000);
    assert.equal(enlarged?.source, source);
    assert.equal(enlarged?.boxes.length, 22);
    context.document = document;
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
    const line = (text, confidence) => ({ text, confidence });
    const uncertain = line("東館-0B", 12);
    const matches = [line("束館-OB", 62), line("束館-OB", 75), line("束館-OB", 80)];
    assert.equal(context.chooseMixedGridLabel(uncertain, matches), matches[2]);
    assert.equal(context.chooseMixedGridLabel(uncertain, matches.slice(1)), uncertain);
    assert.equal(context.chooseMixedGridLabel(line("東館-0B", 90), matches).text, "東館-0B");
    assert.equal(context.chooseMixedGridLabel(uncertain, matches.map(c => ({ ...c, text: "束館-ZB" }))), uncertain);
    assert.equal(context.chooseMixedGridLabel(uncertain, [matches[0], matches[1], line("束館-0B", 85)]), uncertain);
    assert.equal(context.chooseMixedGridLabel(uncertain, Array.from({ length: 3 }, () => line("別名-DC", 90))), uncertain);
    const weak = line("A1区", 64), strong = line("AI区", 84);
    assert.equal(context.chooseGridLine(weak, [strong, line("A1区", 32)]), strong);
    assert.equal(context.chooseGridLine(strong, [weak]), strong);
    assert.equal(context.chooseGridLine(weak, [line("全く別の文章", 98)]), weak);
    assert.equal(context.chooseGridLine(weak, [line("A1", 95)]), weak);
    assert.equal(context.chooseGridLine(weak, []), weak);
    const note = line("案内(ひがし口", 82);
    const doubled = line("案内(ひかがし口)", 90);
    assert.equal(context.chooseGridLine(note, [doubled]), note);
    assert.equal(context.chooseGridLine(note, [doubled, line("案内(ひかし口", 84)]).text, "案内(ひかし口)");
    assert.equal(context.chooseGridLine(line("アカウント", 65), [line("アウント", 93)]).text, "アカウント");
    assert.equal(gridSpeechText(["≥ 12", "≤5", "A≥2", ">8"]), "12以上\n5以下\nA≥2\n>8");
    const wedge = ["##......", ".####...", "...####.", ".....###", "...####.", ".####...", "##......", "........", "########"];
    const symbol = rows => {
        const mask = rows.map(row => row + "....##");
        return context.gridComparator(Uint8Array.from(mask.join(""), ch => Number(ch === "#")), 14, rows.length);
    };
    assert.equal(symbol(wedge), "≥");
    assert.equal(symbol(wedge.map(r => [...r].reverse().join(""))), "≤");
    assert.equal(symbol(wedge.slice(0, -1)), "");
    assert.equal(symbol(wedge.map(r => "########")), "");
    assert.equal(context.gridRetryModes(line("案内された時刻から受付を開始します", 84), false).length, 0);
    assert.ok(context.gridRetryModes(line("請求金額", 62), false).length);
    const label = line("2カガイド-XYZ", 50), expanded = line("2ガイド-XYIZ", 90);
    assert.equal(context.chooseGridLine(label, [expanded]), label);
    assert.equal(context.chooseGridLine(label, [expanded, line("2ガイド-XYIZ", 70)]), expanded);
    const noisy = line("駅前通りの受受付窓口", 60), clear = line("駅前通りの受付窓口", 93);
    assert.equal(context.chooseGridLine(noisy, [clear]), noisy);
    assert.equal(context.chooseGridLine(noisy, [clear, line(clear.text, 85)]), clear);
    const amount = line("領収額は1100円", 54), lost = line("領収額は100円", 95);
    assert.equal(context.chooseGridLine(amount, [lost, line(lost.text, 93)]), amount);
    const low = line("招待が届きます", 83), other = line("案内が届きます", 70);
    const variants = [other, line("案内が居きます", 67)];
    assert.equal(context.chooseGridLine(low, variants), low);
    const repeated = [line("案内が必要", 94), line("案内があります", 91)];
    assert.equal(context.chooseGridLine(low, variants, repeated), low);
    const withScores = (l, confidence) => ({ ...l, words: [{ symbols: [...l.text].map(text => ({ text, confidence })) }] });
    const corroborated = variants.map(l => withScores(l, 96));
    const strongBase = withScores(low, 98);
    assert.equal(context.chooseGridLine(strongBase, corroborated, repeated), strongBase);
    assert.equal(context.chooseGridLine(withScores(low, 82), corroborated, repeated), corroborated[0]);
    assert.equal(context.chooseGridLine(line("コーヒー豆", 93), [line("コヒ豆", 94)]).text, "コーヒー豆");
    const gray = { width: 420 };
    const result = await recognizeOcrGrid(grid, gray, worker());
    assert.deepEqual(Array.from(splitText(gridSpeechText(result.cells))), [
        ...queries[0], "名称", "会場", "時間", "料金", "講演", "中央公民館", "午前", "無料", ...body.slice(9)
    ]);
    for (const mode of ["low", "shift", "lost"]) {
        assert.equal(await recognizeOcrGrid(grid, gray, worker(mode)), null);
    }
    assert.equal(await recognizeOcrGrid(grid, gray, worker(), { remaining: 1, deadline: Infinity }), null);
    // 長文・短文を別々に認識しても、表題を含む元の位置に戻す。
    const batch = context.recognizeGridBatch;
    const paired = {
        headerGrid: true, titleCount: 1, source: { width: 400, height: 200 },
        boxes: [300, 40, 200, 35, 180].map((w, i) => ({
            bands: [{ x0: 0, x1: w, y0: i * 20, y1: i * 20 + 12 }]
        }))
    };
    const seen = [];
    context.recognizeGridBatch = async boxes => {
        const cells = boxes.map(b => String(b.bands[0].y0));
        seen.push(cells.join(","));
        return { cells, confidence: 90 };
    };
    const regrouped = await recognizeOcrGrid(paired, { width: 600, height: 300 }, worker());
    assert.deepEqual(seen, ["0", "60,120", "30,90"]);
    assert.equal(regrouped.cells.join(","), "0,30,60,90,120");
    context.recognizeGridBatch = batch;
    console.log("header grid reading: passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
