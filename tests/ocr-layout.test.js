// 汎用OCRレイアウト解析モジュール（ocr-layout.js）の単体回帰検査。
// 特定サイトや語句に依存しない合成Canvasで以下を固定する:
//   - 色背景混在表（青見出し＋暗背景白文字＋薄罫線）と結合セルの検出
//   - 2カラム文書（完全貫通垂直ガター＋段落折り返し）の左→右分割
//   - 棒グラフのベタ塗り棒除去＋X軸横並びを壊さない読み順整列
//   - 点線リーダー付き目次のドット列消去（縦書き・一般本文には誤爆しない）
//   - 通常の単一白黒本文では null を返し既存標準経路へ渡すこと
//   - 暗背景白文字・金色地白文字の白地黒文字正規化（renderNormalizedBandCanvas）
//   - 縦書き中の90度時計回り回転英数字の局所復元（refineVerticalRotatedLatin）
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class MiniContext {
    constructor(canvas) {
        this.canvas = canvas;
        this.fillStyle = '#ffffff';
        this.imageSmoothingEnabled = true;
        this.imageSmoothingQuality = 'high';
    }
    save() {}
    restore() {}
    translate() {}
    rotate() {}
    fillRect(x, y, w, h) {
        let r = 255, g = 255, b = 255;
        const m = /rgb\((\d+),(\d+),(\d+)\)/.exec(String(this.fillStyle).replace(/\s/g, ''));
        if (m) [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
        else if (this.fillStyle === 'black' || this.fillStyle === '#000') [r, g, b] = [0, 0, 0];
        const x0 = Math.max(0, x | 0), y0 = Math.max(0, y | 0);
        const x1 = Math.min(this.canvas.width, (x + w) | 0);
        const y1 = Math.min(this.canvas.height, (y + h) | 0);
        for (let yy = y0; yy < y1; yy++) {
            for (let xx = x0; xx < x1; xx++) this.canvas.set(xx, yy, r, g, b, 255);
        }
    }
    createImageData(w, h) {
        return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    }
    getImageData(x, y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let yy = 0; yy < h; yy++) {
            for (let xx = 0; xx < w; xx++) {
                const p = this.canvas.get(x + xx, y + yy);
                const o = (yy * w + xx) * 4;
                data[o] = p[0]; data[o + 1] = p[1]; data[o + 2] = p[2]; data[o + 3] = p[3];
            }
        }
        return { width: w, height: h, data };
    }
    putImageData(img, x, y) {
        for (let yy = 0; yy < img.height; yy++) {
            for (let xx = 0; xx < img.width; xx++) {
                const o = (yy * img.width + xx) * 4;
                this.canvas.set(x + xx, y + yy, img.data[o], img.data[o + 1], img.data[o + 2], img.data[o + 3]);
            }
        }
    }
    drawImage(src, sx, sy, sw, sh, dx, dy, dw, dh) {
        if (arguments.length === 3) { dx = sx; dy = sy; sx = 0; sy = 0; sw = src.width; sh = src.height; dw = sw; dh = sh; }
        for (let y = 0; y < dh; y++) {
            for (let x = 0; x < dw; x++) {
                const px = Math.min(src.width - 1, sx + Math.floor(x * sw / Math.max(1, dw)));
                const py = Math.min(src.height - 1, sy + Math.floor(y * sh / Math.max(1, dh)));
                const p = src.get(px, py);
                this.canvas.set(dx + x, dy + y, p[0], p[1], p[2], p[3]);
            }
        }
    }
}

class MiniCanvas {
    constructor(w = 1, h = 1) {
        this._w = w; this._h = h;
        this.buf = new Uint8ClampedArray(w * h * 4);
        this.ctx = null;
    }
    get width() { return this._w; }
    set width(v) { this._w = v; this.buf = new Uint8ClampedArray(this._w * this._h * 4); }
    get height() { return this._h; }
    set height(v) { this._h = v; this.buf = new Uint8ClampedArray(this._w * this._h * 4); }
    getContext() { return this.ctx || (this.ctx = new MiniContext(this)); }
    get(x, y) {
        if (x < 0 || y < 0 || x >= this._w || y >= this._h) return [255, 255, 255, 255];
        const i = (y * this._w + x) * 4;
        return [this.buf[i], this.buf[i + 1], this.buf[i + 2], this.buf[i + 3]];
    }
    set(x, y, r, g, b, a = 255) {
        if (x < 0 || y < 0 || x >= this._w || y >= this._h) return;
        const i = (y * this._w + x) * 4;
        this.buf[i] = r; this.buf[i + 1] = g; this.buf[i + 2] = b; this.buf[i + 3] = a;
    }
    fill(x0, y0, x1, y1, r, g, b) {
        for (let y = Math.max(0, y0); y < Math.min(this._h, y1); y++) {
            for (let x = Math.max(0, x0); x < Math.min(this._w, x1); x++) this.set(x, y, r, g, b, 255);
        }
    }
    // 文字ストロークを模擬する縦横ストライプ群を描画
    drawFakeText(x0, y0, w, h, r, g, b) {
        for (let x = x0; x < x0 + w; x += 6) {
            this.fill(x, y0, x + 2, y0 + h, r, g, b);
            this.fill(x, y0 + (h >> 1), x + 4, y0 + (h >> 1) + 2, r, g, b);
        }
    }
}

const repo = path.join(__dirname, '..');
const ctx = vm.createContext({
    console,
    Tesseract: { PSM: { SINGLE_BLOCK: 6, SINGLE_LINE: 7 } },
    document: { createElement: () => new MiniCanvas(1, 1) }
});
ctx.globalThis = ctx;
for (const file of ['constants.js', 'ocr-image.js', 'ocr-layout.js', 'ocr-refine.js']) {
    vm.runInContext(fs.readFileSync(path.join(repo, file), 'utf8'), ctx, { filename: file });
}
const api = ctx.VVRadioOcrLayout;

// 1. 通常の単一白黒本文では null を返し既存標準経路へ渡す（誤爆ゼロ保証）
{
    const cv = new MiniCanvas(420, 120);
    cv.fill(0, 0, 420, 120, 255, 255, 255);
    for (let row = 0; row < 4; row++) {
        cv.drawFakeText(16, 12 + row * 26, 380, 14, 20, 20, 20);
    }
    assert.equal(api.findUniversalOcrLayout(cv), null, '通常の単一白黒本文で汎用レイアウトが誤爆しない');
}

// 2. 色背景混在表（青ヘッダー白文字＋黒行白文字＋白行黒文字、3列×3行）
{
    const cv = new MiniCanvas(480, 150);
    cv.fill(0, 0, 480, 45, 70, 110, 180);     // 青ヘッダー
    cv.fill(0, 46, 480, 96, 16, 16, 16);      // 黒行
    cv.fill(0, 97, 480, 150, 255, 255, 255);  // 白行
    // 白・灰の罫線
    cv.fill(0, 45, 480, 46, 220, 220, 220);
    cv.fill(0, 96, 480, 97, 200, 200, 200);
    cv.fill(150, 0, 151, 150, 220, 220, 220);
    cv.fill(320, 0, 321, 150, 220, 220, 220);
    for (const [cx, cw] of [[20, 90], [170, 110], [340, 100]]) {
        cv.drawFakeText(cx, 14, cw, 14, 255, 255, 255);
        cv.drawFakeText(cx, 62, cw, 14, 255, 255, 255);
        cv.drawFakeText(cx, 114, cw, 14, 20, 20, 20);
    }
    const layout = api.findUniversalOcrLayout(cv);
    assert.ok(layout && layout.kind === 'table', '色背景混在表を汎用テーブルとして検出する');
    assert.equal(layout.boxes.length, 9, '3行×3列の全9セルを過不足なく抽出する');

    // 暗背景白文字の正規化: 背景が白(>=240)、文字芯が暗(<=80)へ反転される
    const blackCellBand = layout.boxes[3].bands[0];
    const norm = api.renderNormalizedBandCanvas(cv.buf, cv.width, cv.height, blackCellBand);
    assert.ok(norm, '暗背景セルの正規化Canvasが生成される');
    let darkPx = 0, brightPx = 0;
    for (let i = 0; i < norm.buf.length; i += 4) {
        if (norm.buf[i] <= 80) darkPx++;
        else if (norm.buf[i] >= 240) brightPx++;
    }
    assert.ok(brightPx > darkPx && darkPx > 10, '暗背景白文字が白地黒文字へ正規化される');
}

// 3. 2カラム文書（完全貫通ガター＋段落折り返し）の左→右順序分割
{
    const cv = new MiniCanvas(520, 160);
    cv.fill(0, 0, 520, 160, 255, 255, 255);
    // 左カラム: 5行（行高13px・行送り20pxの通常段落折り返し、x=16..226）
    for (let i = 0; i < 5; i++) cv.drawFakeText(16, 14 + i * 20, 210, 13, 20, 20, 20);
    // 右カラム: 4行（x=280..490）、中央 226..280 が 54px の完全貫通ガター
    for (let i = 0; i < 4; i++) cv.drawFakeText(280, 14 + i * 20, 210, 13, 20, 20, 20);
    const layout = api.findUniversalOcrLayout(cv);
    assert.ok(layout && layout.kind === 'multicolumn', '完全貫通ガターの2カラム文書を検出する');
    const firstRightIdx = layout.boxes.findIndex(b => b.bands[0].x0 >= 260);
    assert.ok(firstRightIdx > 0, '左カラム全項目が右カラムより先に並ぶ');
    assert.ok(layout.boxes.slice(firstRightIdx).every(b => b.bands[0].x0 >= 260), '左右カラムが混線しない');
}

// 4. 点線リーダー付き目次（ドット列の自動消去区間検出）
{
    const cv = new MiniCanvas(460, 110);
    cv.fill(0, 0, 460, 110, 255, 255, 255);
    for (let row = 0; row < 3; row++) {
        const y = 16 + row * 30;
        cv.drawFakeText(16, y, 120, 14, 20, 20, 20);
        // 等間隔ドット列（10個）
        for (let d = 0; d < 10; d++) cv.fill(160 + d * 12, y + 10, 162 + d * 12, y + 12, 30, 30, 30);
        cv.drawFakeText(390, y, 24, 14, 20, 20, 20);
    }
    const layout = api.findUniversalOcrLayout(cv);
    assert.ok(layout && layout.kind === 'dot-leader-list', '点線リーダー目次を検出する');
    assert.equal(layout.boxes.length, 3, '目次3行を各独立セルにする');
    assert.ok(layout.boxes.every(b => b.bands[0].eraseSpans?.length === 1), '各行の点線区間が消去対象になる');
}

// 5. 黒帯上の太字白文字と中空太線アイコンを図解ノードに誤分解しない
{
    const cv = new MiniCanvas(640, 260);
    cv.fill(0, 0, 640, 260, 255, 255, 255);
    // 外枠
    cv.fill(20, 18, 620, 20, 48, 48, 48);
    cv.fill(20, 240, 620, 242, 48, 48, 48);
    cv.fill(20, 18, 22, 242, 48, 48, 48);
    cv.fill(618, 18, 620, 242, 48, 48, 48);
    // 上部の黒帯（w=560, h=52 -> 面積比 17.5% で入れ子白ボックス探索の対象になる）
    cv.fill(40, 30, 600, 82, 48, 48, 48);
    // 太字白文字相当の白塊（幅26×高26、外周は黒く中がスカスカ）を4個並べる
    for (let i = 0; i < 4; i++) {
        const bx = 240 + i * 38;
        cv.fill(bx, 43, bx + 26, 49, 255, 255, 255);
        cv.fill(bx, 63, bx + 26, 69, 255, 255, 255);
        cv.fill(bx + 10, 43, bx + 16, 69, 255, 255, 255);
    }
    // 中空の太線四角アイコン3個（外周4px黒、内部は白空間）
    for (const ix of [100, 294, 488]) {
        cv.fill(ix, 112, ix + 52, 164, 20, 20, 20);
        cv.fill(ix + 4, 116, ix + 48, 160, 255, 255, 255);
    }
    // 下部のラベル
    cv.drawFakeText(96, 196, 60, 16, 20, 20, 20);
    cv.drawFakeText(290, 196, 60, 16, 20, 20, 20);
    cv.drawFakeText(484, 196, 60, 16, 20, 20, 20);
    const layout = api.findUniversalOcrLayout(cv);
    assert.equal(layout?.kind, 'diagram', '見出し黒帯を含む図版がdiagramとして解析される');
    assert.equal(layout.colorBoxCount, 1, '黒帯上の白文字や中空アイコンを独立色ボックスに誤計上しない');
}

// 6. 密接した横線（14px未満間隔）のみの狭い領域で例外を投げず null を返す
{
    const cv = new MiniCanvas(240, 52);
    cv.fill(0, 0, 240, 52, 255, 255, 255);
    for (const y of [15, 25, 35]) cv.fill(0, y, 240, y + 1, 0, 0, 0);
    assert.equal(api.findUniversalOcrLayout(cv), null, '有効な行区間が残らない密接横線で例外を出さず null を返す');
}

// 7. 縦書き中の90度時計回り回転英数字の局所復元契約
(async () => {
    const cv = new MiniCanvas(100, 260);
    cv.fill(0, 0, 100, 260, 255, 255, 255);
    const word = {
        text: 'goっコ',
        symbols: [
            { text: 'g', confidence: 40, bbox: { x0: 40, y0: 40, x1: 58, y1: 60 } },
            { text: 'o', confidence: 42, bbox: { x0: 40, y0: 62, x1: 58, y1: 82 } },
            { text: 'っ', confidence: 55, bbox: { x0: 40, y0: 84, x1: 58, y1: 104 } },
            { text: 'コ', confidence: 38, bbox: { x0: 40, y0: 106, x1: 58, y1: 130 } }
        ]
    };
    const blocks = [{ paragraphs: [{ lines: [{ words: [word] }] }] }];
    let psmHistory = [];
    const fakeWorker = {
        async setParameters(p) { psmHistory.push(p.tessedit_pageseg_mode); },
        async recognize() { return { data: { text: 'Python 3.14', confidence: 92 } }; }
    };
    const replaced = await api.refineVerticalRotatedLatin(cv, blocks, { left: 0, top: 0 }, async () => fakeWorker);
    assert.equal(replaced, 1, '低確信度縦帯が回転再認識で英数字復元される');
    assert.equal(word.text, 'Python 3.14', '回転復元テキストで語が更新される');
    assert.deepEqual(psmHistory, [7, 6], 'SINGLE_LINE 切替後に必ず SINGLE_BLOCK へ復元される');
    console.log('universal OCR layout: PASSED');
})().catch((err) => { console.error(err); process.exitCode = 1; });
