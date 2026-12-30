// OCRの画像前処理と組版方向の判定。
// offscreen.html（ページ内範囲選択のOCR）と capture.html（タブでの範囲選択のOCR）の
// 両方から使う。認識そのものは ocr-common.js が行う。
//
// 拡張機能ページ（extension_pages の CSP が適用されるコンテキスト）での実行を前提とする。

// ===== canvas の共通ヘルパー =====

/**
 * 指定サイズの canvas を作る。
 * @param {number} width
 * @param {number} height
 * @returns {HTMLCanvasElement}
 */
function createOcrCanvas(width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    return canvas;
}

/**
 * 拡大・縮小に補間を効かせた canvas とその 2D コンテキストを作る。
 * @param {number} width
 * @param {number} height
 * @param {boolean} [willReadFrequently] CPU側で画素を読む用途なら true
 * @returns {{canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D}}
 */
function createSmoothOcrCanvas(width, height, willReadFrequently = false) {
    const canvas = createOcrCanvas(width, height);
    const ctx = canvas.getContext("2d",
        willReadFrequently ? { willReadFrequently: true } : undefined);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    return { canvas, ctx };
}

/**
 * canvas 全体の画素（RGBA）を読み出す。
 * @param {HTMLCanvasElement} canvas
 * @returns {Uint8ClampedArray}
 */
function readOcrCanvasPixels(canvas) {
    return canvas.getContext("2d", { willReadFrequently: true })
        .getImageData(0, 0, canvas.width, canvas.height).data;
}

/**
 * 平均輝度から「インク（文字）が暗い側か明るい側か」を決める。
 * ダークモードの白抜き文字にも対応するため、固定のしきい値ではなく画像ごとに判断する。
 * @param {Uint8ClampedArray} pixels RGBA の画素列
 * @returns {{mean: number, darkInk: boolean}}
 */
function measureOcrInkPolarity(pixels) {
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) {
        sum += (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
    }
    const mean = sum / (pixels.length / 4);
    return { mean, darkInk: mean >= 128 };
}

// ===== 切り出し・拡大・余白 =====

/**
 * 画像ソース（img要素・ImageBitmap等）の指定範囲を canvas に切り出す。
 * ここでは原寸のまま切り出し、認識精度向上のための前処理（拡大＋二値化）は
 * recognizeWithOrientation 内の prepareOcrCanvas で行う。
 */
function cropToOcrCanvas(source, sx, sy, sw, sh) {
    const canvas = createOcrCanvas(sw, sh);
    // この出力は直後の組版方向判定で画素を読む。最初のcontext生成時から
    // readback用途を明示し、後から指定しても反映されないCanvas実装を避ける。
    canvas.getContext("2d", { willReadFrequently: true })
        .drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    return canvas;
}

// Tesseract へ渡す認識入力で、インク（文字）と画像端の間に最低限確保する背景の余白（px）。
// Tesseract は文字が画像端に接すると行分割・文字認識が崩れる（公式 FAQ も 10px 程度の
// 余白を推奨）。ユーザーの範囲選択は文字の枠ぎりぎりをなぞることが多く、選択枠に列の
// 右端や行の上端が接した入力がそのまま認識に渡っていた。
// 実測（tools/ocr-e2e、2026-08-17）: 33入力をインク境界ぴったりに切り詰めた入力では
// 誤り合計 362→119（全33入力で改善・悪化0）で、余白付きの元画像（123）と同じ水準まで
// 回復する。一方、既に十分な余白（12〜36px）がある画像へさらに一律 10px を足すと、
// 出力が別の形で揺れて 1 入力で悪化した（msgo_neko_v_19 1→3）。そのため余白は一律に足す
// のではなく、辺ごとに「インクまでの距離がこの値に満たない分だけ」足す（既に余白がある
// 画像は無変更＝出力バイト一致）。余白は「認識に渡す画像」にだけ付け、組版方向の判定
// （detectTextOrientation / pickOcrTextPatch）と面積によるしきい値の判定は元の無余白画像で
// 行う（余白を先に付けると局所パッチの格子がずれ、大きな縦書き画像の方向が
// 変わって全滅する事故を実測: ms_body 4→236。当時の上限 40万px・パッチ 240px）。
const OCR_INPUT_PAD_PX = 10;

// 背景輝度の推定に使う、画像端からの画素の帯の幅（px）
const OCR_INPUT_PAD_SAMPLE_PX = 2;

// 背景輝度からこれ以上離れた画素を「インク」とみなす（余白の測定用。AA の縁の薄い画素は
// 数えず、文字の芯（白地の黒文字で差 150 以上、薄いグレー文字でも 80 以上）だけを拾う）
const OCR_INPUT_INK_CONTRAST = 40;

/**
 * 画像の背景輝度を、外周の画素の輝度ヒストグラムの最頻値で推定する。
 * 余白の目的は「画像端との連続性」なので、画像全体の多数派ではなく端の画素だけを見る
 * （写真・グラデーション・2色背景でも端に段差を作りにくい）。暗背景の白抜き文字にも
 * そのまま追従する。透明な画素（alpha < 255）は集計から外す。
 * @param {HTMLCanvasElement} canvas
 * @param {Uint8ClampedArray|null} [pixels] 同じcanvasから取得済みのRGBA画素
 * @returns {number} 0-255
 */
function estimateOcrBackgroundLuminance(canvas, pixels = null) {
    const width = canvas.width;
    const height = canvas.height;
    const sourcePixels = pixels || readOcrCanvasPixels(canvas);
    const hist = new Int32Array(256);
    const band = OCR_INPUT_PAD_SAMPLE_PX;
    const count = (x, y) => {
        const i = (y * width + x) * 4;
        if (sourcePixels[i + 3] < 255) return;
        hist[(0.299 * sourcePixels[i] + 0.587 * sourcePixels[i + 1]
            + 0.114 * sourcePixels[i + 2]) | 0]++;
    };
    for (let y = 0; y < height; y++) {
        if (y < band || y >= height - band) {
            for (let x = 0; x < width; x++) count(x, y);
            continue;
        }
        for (let x = 0; x < Math.min(band, width); x++) count(x, y);
        for (let x = Math.max(band, width - band); x < width; x++) count(x, y);
    }
    let best = 255;
    for (let l = 0; l < 256; l++) if (hist[l] > hist[best]) best = l;
    return best;
}

/**
 * 画像の各辺から、最も近いインク画素までの距離（px）を測る。
 * インクが無ければ各辺とも画像の幅/高さを返す。
 * @param {HTMLCanvasElement} canvas
 * @param {number} background 背景輝度（estimateOcrBackgroundLuminance）
 * @param {Uint8ClampedArray|null} [pixels] 同じcanvasから取得済みのRGBA画素
 * @returns {{left: number, top: number, right: number, bottom: number}}
 */
function measureOcrInkMargins(canvas, background, pixels = null) {
    const width = canvas.width;
    const height = canvas.height;
    const sourcePixels = pixels || readOcrCanvasPixels(canvas);
    let minX = width, minY = height, maxX = -1, maxY = -1;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            if (sourcePixels[i + 3] < 255) continue;
            const l = 0.299 * sourcePixels[i] + 0.587 * sourcePixels[i + 1]
                + 0.114 * sourcePixels[i + 2];
            if (Math.abs(l - background) < OCR_INPUT_INK_CONTRAST) continue;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
        }
    }
    if (maxX < 0) return { left: width, top: height, right: width, bottom: height };
    return { left: minX, top: minY, right: width - 1 - maxX, bottom: height - 1 - maxY };
}

/**
 * 認識入力の各辺に、指定した幅の背景色の余白を付ける。
 * 4辺とも 0 なら元の canvas をそのまま返す（無変更）。
 * @param {HTMLCanvasElement} source
 * @param {{left: number, top: number, right: number, bottom: number}} insets 各辺の余白（px）
 * @param {number} [background] 背景輝度（省略時は source から推定）
 * @returns {HTMLCanvasElement}
 */
function padOcrCanvas(source, insets, background = null) {
    const left = Math.max(0, Math.round(insets?.left || 0));
    const top = Math.max(0, Math.round(insets?.top || 0));
    const right = Math.max(0, Math.round(insets?.right || 0));
    const bottom = Math.max(0, Math.round(insets?.bottom || 0));
    if (left + top + right + bottom === 0) return source;
    const fill = Number.isFinite(background) ? background : estimateOcrBackgroundLuminance(source);
    const canvas = createOcrCanvas(source.width + left + right, source.height + top + bottom);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = `rgb(${fill},${fill},${fill})`;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, left, top);
    return canvas;
}

/**
 * インクと画像端の間に最低 minMargin px の背景を確保する（OCR_INPUT_PAD_PX のコメント参照）。
 * 既にその余白がある辺には何も足さない。全辺に余白があれば canvas は元のまま返る。
 * @param {HTMLCanvasElement} source
 * @param {number} minMargin
 * @returns {{canvas: HTMLCanvasElement, insets: {left: number, top: number, right: number, bottom: number}}}
 *   insets は各辺に足した余白（元の画像端が新しい canvas のどこにあるか）
 */
function padOcrCanvasToMargin(source, minMargin) {
    const none = { left: 0, top: 0, right: 0, bottom: 0 };
    if (!(minMargin > 0)) return { canvas: source, insets: none };
    // 背景推定と余白測定は同じ全画面画素を使う。別々にgetImageDataすると、
    // 大きな選択範囲ほどCPU転送が重複し、Chromeのreadback警告も発生しやすい。
    const pixels = readOcrCanvasPixels(source);
    const background = estimateOcrBackgroundLuminance(source, pixels);
    const margins = measureOcrInkMargins(source, background, pixels);
    const insets = {
        left: Math.max(0, minMargin - margins.left),
        top: Math.max(0, minMargin - margins.top),
        right: Math.max(0, minMargin - margins.right),
        bottom: Math.max(0, minMargin - margins.bottom)
    };
    return { canvas: padOcrCanvas(source, insets, background), insets };
}

// 縦書きの選択範囲に混じる「本文列と直交する細いインクの帯」（書籍の柱＝ページ上部の
// 書名・章名、ページ番号、下端のノンブル）を認識前に背景で塗りつぶすためのしきい値。
//
// 縦書きページでは柱は本文列の上を横切るため、縦書きモデルは柱を列ごとに切り刻んで
// 各列の先頭へ1〜2文字ぶんの断片として出力する。断片は本文として読み上げられ、
// 「ホソ」「エイエイ」「ク」のような無意味な語が文の間に入る（実測: 新潮社の試し読み
// ページの右9列の選択で余剰8文字のうち4文字が柱の断片、全体の選択では9文字）。
// 柱そのものは横書きなので縦書きモデルでは読めておらず（実測: 柱16文字はどの倍率でも
// 出力に現れない）、塗りつぶしても読み上げから失われる文字は無い。
//
// 判定は「行ごとのインク量から帯を切り出し、主帯（最も高い帯）に対して十分に薄く、
// 主帯と明確に離れている帯」だけを対象にする。横書きの複数行テキストは帯が多数に
// なるため OCR_OUTLIER_BAND_MAX_BANDS で除外され、1行だけの選択は主帯しか無く
// 対象にならない（＝この処理は縦書きの本文ブロック＋柱の形にだけ発火する）。
const OCR_OUTLIER_BAND_MAX_RATIO = 0.25;
const OCR_OUTLIER_BAND_MIN_GAP_PX = 4;
const OCR_OUTLIER_BAND_MAX_BANDS = 4;
const OCR_OUTLIER_BAND_MAX_COUNT = 2;
// 主帯が入力の高さのこの割合以上を占めていなければ（＝本文ブロックが支配的でなければ）
// 何も塗らない
const OCR_OUTLIER_BAND_MAIN_MIN_RATIO = 0.4;
// 帯のインクの横幅が帯の高さのこの倍数以上であることを要求する。柱は本文列を横切って
// 伸びる（横幅≫高さ）が、縦に数文字だけ離れて置かれた縦書きの短い添え書きは
// 横幅が1文字ぶんしかないため対象外になる。
const OCR_OUTLIER_BAND_MIN_ASPECT = 3;

/**
 * 本文ブロックから外れた細いインクの帯（柱・ページ番号）を探す。
 * @param {HTMLCanvasElement} canvas グレースケール化・余白付与済みの認識入力
 * @returns {Array<{y0: number, y1: number}>} 塗りつぶす帯（無ければ空配列）
 */
function findOcrOutlierInkBands(canvas) {
    const width = canvas.width;
    const height = canvas.height;
    if (!(width > 0) || !(height > 0)) return [];
    const pixels = readOcrCanvasPixels(canvas);
    const { mean, darkInk } = measureOcrInkPolarity(pixels);
    const rowInk = new Int32Array(height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            if (pixels[i + 3] < 255) continue;
            const l = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
            const ink = darkInk
                ? l < mean - OCR_INPUT_INK_CONTRAST : l > mean + OCR_INPUT_INK_CONTRAST;
            if (ink) rowInk[y]++;
        }
    }
    // インクのある行の連なりを帯にする（1〜2pxの隙間は同じ帯として繋げる）
    const bands = [];
    let start = -1;
    let lastInk = -1;
    for (let y = 0; y <= height; y++) {
        const hasInk = y < height && rowInk[y] > 0;
        if (hasInk) {
            if (start < 0) start = y;
            lastInk = y;
        } else if (start >= 0 && (y - lastInk > 2 || y === height)) {
            bands.push({ y0: start, y1: lastInk });
            start = -1;
        }
    }
    if (bands.length < 2 || bands.length > OCR_OUTLIER_BAND_MAX_BANDS) return [];
    let main = bands[0];
    for (const band of bands) {
        if (band.y1 - band.y0 > main.y1 - main.y0) main = band;
    }
    const mainHeight = main.y1 - main.y0 + 1;
    if (mainHeight < height * OCR_OUTLIER_BAND_MAIN_MIN_RATIO) return [];
    const outliers = [];
    for (const band of bands) {
        if (band === main) continue;
        const bandHeight = band.y1 - band.y0 + 1;
        const gap = band.y1 < main.y0 ? main.y0 - band.y1 : band.y0 - main.y1;
        if (bandHeight > mainHeight * OCR_OUTLIER_BAND_MAX_RATIO) return [];
        if (gap < OCR_OUTLIER_BAND_MIN_GAP_PX) return [];
        // 帯のインクが本文列を横切って伸びているか（柱かどうか）を横幅で確かめる
        let minX = width;
        let maxX = -1;
        for (let y = band.y0; y <= band.y1; y++) {
            for (let x = 0; x < width; x++) {
                const i = (y * width + x) * 4;
                if (pixels[i + 3] < 255) continue;
                const l = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
                const ink = darkInk
                    ? l < mean - OCR_INPUT_INK_CONTRAST : l > mean + OCR_INPUT_INK_CONTRAST;
                if (!ink) continue;
                if (x < minX) minX = x;
                if (x > maxX) maxX = x;
            }
        }
        if (maxX < 0 || (maxX - minX + 1) < bandHeight * OCR_OUTLIER_BAND_MIN_ASPECT) return [];
        outliers.push(band);
    }
    if (!outliers.length || outliers.length > OCR_OUTLIER_BAND_MAX_COUNT) return [];
    return outliers;
}

/**
 * 指定した帯（画像の全幅）を背景色で塗りつぶした canvas を返す。
 * 帯が無ければ元の canvas をそのまま返す（無変更）。
 * @param {HTMLCanvasElement} source
 * @param {Array<{y0: number, y1: number}>} bands
 * @param {number} [scale] source が bands の座標系から拡大されている場合の倍率
 * @param {number} [background] 背景輝度（省略時は source から推定）
 * @returns {HTMLCanvasElement}
 */
function fillOcrCanvasBands(source, bands, scale = 1, background = null) {
    if (!bands || !bands.length) return source;
    const fill = Number.isFinite(background) ? background : estimateOcrBackgroundLuminance(source);
    const canvas = createOcrCanvas(source.width, source.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(source, 0, 0);
    ctx.fillStyle = `rgb(${fill},${fill},${fill})`;
    for (const band of bands) {
        const y0 = Math.max(0, Math.floor(band.y0 * scale));
        const y1 = Math.min(source.height, Math.ceil((band.y1 + 1) * scale));
        if (y1 > y0) ctx.fillRect(0, y0, source.width, y1 - y0);
    }
    return canvas;
}

// 小さい文字の再認識用: canvas を高品質補間で拡大する（二値化はしない。
// 明朝体等では二値化が裏目に出るため、拡大のみの候補として確信度で競わせる）。
// 罫線・枠線（表の罫線、ボタンやカードの枠、リンクの下線）を認識前に消すためのしきい値。
//
// 横書きの worker は「1ブロックの横書き」（PSM=SINGLE_BLOCK）を仮定するため、全高を貫く
// 縦の罫線があると行分割そのものが破綻する。実測（2026-08-18、游ゴシック15pxの料金表
// 538x201）: 原画では確信度43・出力が無意味な記号列で、表の行ラベル「標準」「上位」が
// **丸ごと欠落**した。罫線を消すと確信度85、欠落なし。枠で囲んだボタンの中の
// 「キャンセル」も、枠を消して初めて認識結果に現れる（原画ではどのPSMでも出ない）。
//
// 文字の画と罫線は**長さ**で区別できる。1文字ぶんを超えて伸びる画は無いので、その画像に
// 実際に現れているインクの連なりの長さの分布から基準を作る（書体・文字寸・表示倍率に
// 依存しない）。長い連なりが1本も無い画像では**1画素も変えない**ので、罫線の無い文書の
// 出力は変わらない。
const OCR_RULE_LENGTH_RATIO = 3;
// 分布のどこを「その画像でいちばん長い普通の画」とみなすか。
// 上位10%（0.9）では短い画やアンチエイリアスの端点に引きずられて基準が小さくなりすぎ、
// 見出しのような大きい文字の横画まで罫線と誤判定した（実測: 26pxの見出しで
// 「機」→「北」、「方」が欠落）。1文字ぶんの画の長さを拾うため上位1%を見る。
const OCR_RULE_LENGTH_QUANTILE = 0.99;
// これより短い連なりは、分布がどうであれ罫線とみなさない（小さい画像での誤爆防止）
const OCR_RULE_MIN_LENGTH_PX = 24;
// 罫線の太さの上限。CSSの罫線は1〜2px、表示倍率1.5〜2でも3px程度に収まる。
// 太い画（大きな文字の横棒）を巻き込まないための上限でもある。
const OCR_RULE_MAX_THICKNESS_PX = 3;
// 長さの分布を数えるときの上限（これ以上は同じ階級にまとめる）
const OCR_RULE_LENGTH_HISTOGRAM_MAX = 512;
// 太さを測る点の数（連なりに沿って等間隔）。交点で太く見える場所を避けるため複数点で測る。
const OCR_RULE_THICKNESS_SAMPLES = 9;

/**
 * インクの有無を画素単位で表すマスクを作る。
 * @returns {{mask: Uint8Array, background: number}} background は塗り戻しに使う輝度
 */
function buildOcrInkMask(pixels, width, height) {
    const { mean, darkInk } = measureOcrInkPolarity(pixels);
    const mask = new Uint8Array(width * height);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
        if (pixels[i + 3] < 255) continue;
        const l = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
        const ink = darkInk
            ? l < mean - OCR_INPUT_INK_CONTRAST : l > mean + OCR_INPUT_INK_CONTRAST;
        if (ink) mask[p] = 1;
    }
    return { mask, background: darkInk ? 255 : 0 };
}

/**
 * インクの連なり（run）を走査する。horizontal なら行方向、そうでなければ列方向。
 * @param {(start: number, end: number, line: number) => void} onRun end は非包含
 */
function forEachOcrInkRun(mask, width, height, horizontal, onRun) {
    const outer = horizontal ? height : width;
    const inner = horizontal ? width : height;
    for (let a = 0; a < outer; a++) {
        let start = -1;
        for (let b = 0; b <= inner; b++) {
            const ink = b < inner && mask[horizontal ? a * width + b : b * width + a];
            if (ink) {
                if (start < 0) start = b;
                continue;
            }
            if (start >= 0) {
                onRun(start, b, a);
                start = -1;
            }
        }
    }
}

/**
 * 表の罫線・枠線・下線を背景色で塗って消した canvas を返す。
 * 消す対象が1つも無ければ元の canvas をそのまま返す（無変更を保証する）。
 * @param {HTMLCanvasElement} canvas グレースケール化済みの認識入力
 * @returns {HTMLCanvasElement}
 */
function removeOcrRuleLines(canvas) {
    const width = canvas.width;
    const height = canvas.height;
    if (!(width > 1) || !(height > 1)) return canvas;
    const pixels = readOcrCanvasPixels(canvas);
    const { mask, background } = buildOcrInkMask(pixels, width, height);

    // 連なりの長さの分布（縦横をまとめて1つの分布として扱う。文字の画は縦横どちらも
    // 1文字ぶんを超えない）。
    const histogram = new Int32Array(OCR_RULE_LENGTH_HISTOGRAM_MAX + 1);
    let runCount = 0;
    const count = (start, end) => {
        histogram[Math.min(end - start, OCR_RULE_LENGTH_HISTOGRAM_MAX)]++;
        runCount++;
    };
    forEachOcrInkRun(mask, width, height, true, count);
    forEachOcrInkRun(mask, width, height, false, count);
    if (!runCount) return canvas;
    let seen = 0;
    let quantileLength = 1;
    const target = runCount * OCR_RULE_LENGTH_QUANTILE;
    for (let length = 0; length < histogram.length; length++) {
        seen += histogram[length];
        if (seen >= target) { quantileLength = Math.max(1, length); break; }
    }
    const minLength = Math.max(OCR_RULE_MIN_LENGTH_PX, quantileLength * OCR_RULE_LENGTH_RATIO);

    // 連なりの各所で直交方向にインクが何画素続くか＝その位置での太さ。
    const thicknessAt = (position, line, horizontal) => {
        let thickness = 1;
        if (horizontal) {
            for (let d = 1; line - d >= 0 && mask[(line - d) * width + position]; d++) thickness++;
            for (let d = 1; line + d < height && mask[(line + d) * width + position]; d++) thickness++;
        } else {
            for (let d = 1; line - d >= 0 && mask[position * width + (line - d)]; d++) thickness++;
            for (let d = 1; line + d < width && mask[position * width + (line + d)]; d++) thickness++;
        }
        return thickness;
    };
    // 太さは連なりに沿って何点か測り、その**最小**を使う。1点（中央）だけで測ると、
    // 罫線の交点や、罫線に文字が接している場所を引いたときに「太い」と誤判定して
    // その罫線が消え残る。消し残りの断片は縦棒 | として認識され、読み上げに混ざる
    // （実測: 中央1点だけの版では表の各セル区切りに | が出て誤りが増えた）。
    // 文字の画は全長にわたって太いので、最小をとっても細いと判定されることはない。
    const minThickness = (start, end, line, horizontal) => {
        let min = Infinity;
        for (let i = 1; i <= OCR_RULE_THICKNESS_SAMPLES; i++) {
            const position = start + Math.floor(((end - start) * i) / (OCR_RULE_THICKNESS_SAMPLES + 1));
            min = Math.min(min, thicknessAt(position, line, horizontal));
            if (min <= 1) break;
        }
        return min;
    };
    const doomed = new Uint8Array(width * height);
    let removed = 0;
    const mark = (horizontal) => (start, end, line) => {
        if (end - start < minLength) return;
        if (minThickness(start, end, line, horizontal) > OCR_RULE_MAX_THICKNESS_PX) return;
        for (let b = start; b < end; b++) {
            doomed[horizontal ? line * width + b : b * width + line] = 1;
            removed++;
        }
    };
    forEachOcrInkRun(mask, width, height, true, mark(true));
    forEachOcrInkRun(mask, width, height, false, mark(false));
    if (!removed) return canvas;

    const out = createOcrCanvas(width, height);
    const context = out.getContext("2d", { willReadFrequently: true });
    context.drawImage(canvas, 0, 0);
    const imageData = context.getImageData(0, 0, width, height);
    const data = imageData.data;
    for (let p = 0, i = 0; p < doomed.length; p++, i += 4) {
        if (!doomed[p]) continue;
        data[i] = background;
        data[i + 1] = background;
        data[i + 2] = background;
        data[i + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);
    return out;
}

function upscaleOcrCanvas(source, scale) {
    const { canvas, ctx } = createSmoothOcrCanvas(source.width * scale, source.height * scale);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
}

// canvas の一部を切り出しつつ拡大する（組版方向の追加判定用）。
function cropOcrCanvas(source, x, y, width, height, scale) {
    if (!(width > 0) || !(height > 0)) return null;
    const { canvas, ctx } = createSmoothOcrCanvas(
        Math.max(1, Math.round(width * scale)),
        Math.max(1, Math.round(height * scale)));
    ctx.drawImage(source, x, y, width, height, 0, 0, canvas.width, canvas.height);
    return canvas;
}

// ===== グレースケール・二値化 =====

// グレースケール変換。Windows のサブピクセルAA（ClearType）で文字の輪郭に付く
// 色フリンジが濁点・半濁点の幻覚を誘発するため、認識前に輝度のみへ落とす。
// 実測でサブピクセルAAの明朝体は改善（86.3%→88.7%）、その他のフォント・描画方式では
// 精度変化なし（劣化ケースなし）を確認。
function toGrayscale(source) {
    const canvas = createOcrCanvas(source.width, source.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, 0, 0);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = imageData.data;
    for (let i = 0; i < pixels.length; i += 4) {
        const l = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
        pixels[i] = pixels[i + 1] = pixels[i + 2] = l;
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
}

// 大津の方法でしきい値を求める（クラス間分散の最大化）。
// hist は輝度0-255のヒストグラム、n は総画素数。返り値は 0-255 のしきい値。
function computeOtsuThreshold(hist, n) {
    let sumAll = 0;
    for (let t = 0; t < 256; t++) sumAll += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, threshold = 127;
    for (let t = 0; t < 256; t++) {
        wB += hist[t];
        if (wB === 0) continue;
        const wF = n - wB;
        if (wF === 0) break;
        sumB += t * hist[t];
        const mB = sumB / wB;
        const mF = (sumAll - sumB) / wF;
        const v = wB * wF * (mB - mF) * (mB - mF);
        if (v > maxVar) { maxVar = v; threshold = t; }
    }
    return threshold;
}

// 認識前の画像前処理: 2倍拡大（補間）＋大津の二値化＋極性正規化（黒文字/白背景へ）。
// 補間拡大単体はにじみで精度が落ちるが（実測済み）、二値化で輪郭が再鮮鋭化される
// 組み合わせでは小さい文字の漢字誤認識が改善する。ただし効果はフォント依存で、
// ゴシック体では改善（縦書き14pxで92.9%→100%）する一方、明朝体は細い横画が
// 潰れて悪化（実画像で97.2%→93.3%）する。このため常時適用はせず、
// recognizeWithOrientation で「元画像の確信度が低いときの再試行」として使い、
// 確信度の高い方を採用する（確信度はこの選択で正しく序列した: 88/84, 82/90 等）。
// 写真背景等で二値化が破綻した場合（インク率が極端）は元画像をそのまま返す。
const OCR_PREPROCESS_MAX_AREA = 8400000; // 2倍拡大を許す上限画素数（FullHD の2倍相当）

function prepareOcrCanvas(source) {
    // 巨大な選択範囲は拡大せず等倍で二値化のみ行う（処理時間・メモリの保護）
    const scale = source.width * source.height * 4 <= OCR_PREPROCESS_MAX_AREA ? 2 : 1;
    const { canvas, ctx } = createSmoothOcrCanvas(
        source.width * scale, source.height * scale, true);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);

    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = imageData.data;
    const n = pixels.length / 4;
    const lum = new Uint8Array(n);
    const hist = new Array(256).fill(0);
    for (let i = 0, j = 0; i < pixels.length; i += 4, j++) {
        const l = (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) | 0;
        lum[j] = l;
        hist[l]++;
    }

    // 大津の方法でしきい値を決める（クラス間分散の最大化）
    const threshold = computeOtsuThreshold(hist, n);

    // 文字（インク）は少数派の側とみなし、黒文字・白背景に正規化する
    let darkCount = 0;
    for (let j = 0; j < n; j++) if (lum[j] < threshold) darkCount++;
    const darkIsInk = darkCount * 2 <= n;
    const inkRatio = (darkIsInk ? darkCount : n - darkCount) / n;
    // インク率が極端（ほぼ空白 or 写真等で塗り潰し状）なら二値化失敗として元画像を使う
    if (inkRatio < 0.002 || inkRatio > 0.4) return source;

    for (let i = 0, j = 0; i < pixels.length; i += 4, j++) {
        const isInk = darkIsInk ? lum[j] < threshold : lum[j] >= threshold;
        const v = isInk ? 0 : 255;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = v;
        pixels[i + 3] = 255;
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
}

// ===== 組版方向の判定 =====

// 「本当に1行/1列」とみなす、インク帯の厚みの上限（文字の送りの何倍まで許すか）。
// 実測（縦書き/横書き・明朝/ゴシック・15〜24px の61枚）では、1行/2行の画像が
// 0.9〜1.1、複数行のページが 11.3〜41.7 と大きく離れており、その間に値は無い。
const OCR_SINGLE_LINE_THICKNESS_RATIO = 3;

// 「列方向の連続性 ÷ 行方向の連続性」の比で組版方向を推定するときの、確実に言い切れる境界。
// 実サイトの全画面キャプチャ（画像・サイドバー・広告が混在）は、写真やベタ塗りの
// ブロックが縦に長いインクとして効くため、本文が横書きでもこの比が 1.0 を超える。
// 一方、縦書きページから本文だけを切り出すと比が下がる。実測では
//   横書き … 0.39〜1.55（Yahoo 1.55 / Wikipedia 1.51 / 青空索引 1.51）
//   縦書き … 1.54〜2.56（MS明朝の本文切り出し 1.54 / 小説ビューア 2.16〜2.56）
// と**帯が重なっており、画素の統計だけでは分けられない**。
// そこで、確実な範囲だけをこの比で即決し、中間の帯に入ったときは
// 小～中規模は選択範囲全体、大画像は本文小領域を両モデルに掛けて決める。
const OCR_ORIENTATION_SURE_HORIZONTAL = 1.15; // これ以下なら横書きで確定
const OCR_ORIENTATION_SURE_VERTICAL = 1.8;    // これ以上なら縦書きで確定

// 中間帯の入力は、この画素数までは選択範囲全体を縦横2モデルで比較して決める
// （勝った側の認識結果は本文認識として再利用するので、追加コストは負けた側の1回分。
// 精錬（拡大・二値化）を許す上限 OCR_REFINE_MAX_AREA と同じ値にしてあり、精錬1段ぶんの
// 予算を方向の確定に使う）。これを超える全画面級は、縦横2モデルへ全体を同時投入すると
// 低コア端末のCPU・メモリを圧迫するため、文字密度が高い小領域だけで確認する。
// 実測（2026-08-17、ユーザー報告の小説ページを再現した 552x796=44万px の縦書き明朝20px・
// ルビ付き）: 旧上限 40万px を超えていたため 240px パッチで比較され、jpn 77 / jpn_vert 76 と
// 差が付かず横書きに倒れて全文が崩壊（CER 99%）。全体比較なら 72 / 87 で縦書きに決まる。
// 縦書き4枚・横書き5枚の全体比較は差 13〜58 で全て正しく、240px パッチは差 1〜14 で
// 4枚に1枚が誤る。
const OCR_ORIENTATION_FULL_COMPARE_MAX_AREA = 1200000;
// 全画面級で比較に使う小領域の一辺。240px では 20px 明朝の縦書きで縦横の差が 1 しか付かず
// 誤判定した（上記）。480px なら同じ入力で差 9〜18（縦書き6枚・横書き1枚とも正しい方向）。
// 認識コストは 240px の約4倍（実測 1〜1.5秒 → 4秒、2モデル並行）だが、全画面級は元寸の
// 認識だけで 7〜12 秒かかるため、方向を誤って全文が崩れるよりは待ち時間を優先しない。
const OCR_ORIENTATION_PATCH_PX = 480;

/**
 * 切り出した画像の組版方向（横書き/縦書き）をインクの分布から推定する。
 * 横書きは「行間の横方向の空白帯」、縦書きは「列間の縦方向の空白帯」が多く
 * 現れることを利用する。
 * 判定を誤っても、確信度による再認識フォールバックで救済される前提の軽量判定。
 *
 * @param {HTMLCanvasElement} canvas
 * @returns {{orientation: "vertical"|"horizontal", confident: boolean}}
 *   confident=false のときは呼び出し側で認識による確認（resolveOcrOrientation）を行う。
 */
function detectTextOrientation(canvas) {
    const width = canvas.width;
    const height = canvas.height;

    const data = readOcrCanvasPixels(canvas);
    const { mean, darkInk } = measureOcrInkPolarity(data);

    const rowInk = new Array(height).fill(0);
    const colInk = new Array(width).fill(0);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
            const isInk = darkInk ? lum < mean - 30 : lum > mean + 30;
            if (isInk) {
                rowInk[y]++;
                colInk[x]++;
            }
        }
    }

    // インクが連続する帯を数え、本数・中央ピッチ（帯の開始間隔）・最大の厚みを得る。
    const inkBands = (profile) => {
        let count = 0;
        let thick = 0;
        let start = -1;
        let prevStart = -1;
        const pitches = [];
        for (let i = 0; i <= profile.length; i++) {
            const on = i < profile.length && profile[i] > 0;
            if (on && start < 0) {
                start = i;
                if (prevStart >= 0) pitches.push(start - prevStart);
                prevStart = start;
            } else if (!on && start >= 0) {
                count++;
                if (i - start > thick) thick = i - start;
                start = -1;
            }
        }
        pitches.sort((a, b) => a - b);
        return { count, thick, pitch: pitches.length ? pitches[Math.floor(pitches.length / 2)] : 0 };
    };
    const rowBands = inkBands(rowInk);
    const colBands = inkBands(colInk);

    // アスペクト比だけで決めてよいのは「本当に1行/1列」のときだけ。
    // ビューポート全体のキャプチャ（例 1920x950 ＝ 比2.0）は複数行/複数列なので、
    // 比で決め打ちすると縦書きページを必ず横書きと誤判定して読み上げが破綻する
    // （実測: 縦書き 1544x724 で CER 102.7%、横書き 444x960 で 99.1%）。
    // 1行/1列かどうかは、テキストの進行方向に直交する側（＝帯の本数が少ない側）の
    // インクの厚みが、進行方向の繰り返しピッチ（＝文字の送り）数個分に収まるかで見る。
    const minorIsRow = rowBands.count <= colBands.count;
    const minorThickness = minorIsRow ? rowBands.thick : colBands.thick;
    const advance = minorIsRow ? colBands.pitch : rowBands.pitch;
    if (advance > 0 && minorThickness <= advance * OCR_SINGLE_LINE_THICKNESS_RATIO) {
        // 1行の横書きと複数列の縦書きは投影プロファイルでは区別できないため、
        // この場合に限りアスペクト比で決める。
        if (height > width * 1.8) return { orientation: "vertical", confident: true };
        if (width > height * 1.8) return { orientation: "horizontal", confident: true };
    }

    // テキストの進行方向にはインクが長く連続する（横書き＝行に沿って横方向、
    // 縦書き＝列に沿って縦方向）。行/列プロファイルのピーク充填率
    // （その行/列の何割がインクか）を比較して方向を推定する。
    // 外れ値（罫線等）の影響を避けるため最大値ではなく上位5%点を使う。
    const peakFillRatio = (profile, denominator) => {
        const sorted = [...profile].sort((a, b) => b - a);
        const peak = sorted[Math.floor(sorted.length * 0.05)] || 0;
        return peak / denominator;
    };

    const rowPeak = peakFillRatio(rowInk, width);   // 高ければ横書き（行方向に連続）
    const colPeak = peakFillRatio(colInk, height);  // 高ければ縦書き（列方向に連続）
    const ratio = colPeak / (rowPeak || 1e-9);
    if (ratio <= OCR_ORIENTATION_SURE_HORIZONTAL) return { orientation: "horizontal", confident: true };
    if (ratio >= OCR_ORIENTATION_SURE_VERTICAL) return { orientation: "vertical", confident: true };
    // 中間帯。暫定値は返すが、呼び出し側で認識による確認を行う。
    return { orientation: ratio > 1.5 ? "vertical" : "horizontal", confident: false };
}

/**
 * 大画像の方向確認用に、文字らしい領域を1か所だけ小さく切り出す。
 * 小さいキャプチャでは使わず、選択範囲全体の比較を優先する。
 * 「インクの切り替わりが多い」＝文字。写真やベタ塗りは切り替わりが少なく、
 * インク率も極端になるので除外できる。
 * @param {HTMLCanvasElement} canvas
 * @param {number} size 切り出す正方形の一辺（画素）
 * @returns {HTMLCanvasElement|null} 文字らしい場所が無ければ null
 */
function pickOcrTextPatch(canvas, size) {
    const width = canvas.width;
    const height = canvas.height;
    const data = readOcrCanvasPixels(canvas);
    const { mean, darkInk } = measureOcrInkPolarity(data);

    const cell = 40;
    const gw = Math.max(1, Math.floor(width / cell));
    const gh = Math.max(1, Math.floor(height / cell));
    const score = new Float64Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
        for (let gx = 0; gx < gw; gx++) {
            let transitions = 0;
            let ink = 0;
            // 2行おきに走査して計算量を抑える（傾向を見るだけなので十分）
            for (let y = gy * cell; y < Math.min((gy + 1) * cell, height); y += 2) {
                let prev = false;
                for (let x = gx * cell; x < Math.min((gx + 1) * cell, width); x++) {
                    const i = (y * width + x) * 4;
                    const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
                    const cur = darkInk ? lum < mean - 30 : lum > mean + 30;
                    if (cur !== prev) transitions++;
                    if (cur) ink++;
                    prev = cur;
                }
            }
            const ratio = ink / (cell * cell / 2);
            score[gy * gw + gx] = (ratio > 0.03 && ratio < 0.6) ? transitions : 0;
        }
    }

    const pw = Math.min(size, width);
    const ph = Math.min(size, height);
    const cw = Math.max(1, Math.round(pw / cell));
    const ch = Math.max(1, Math.round(ph / cell));
    let bestX = 0, bestY = 0, bestScore = -1;
    for (let gy = 0; gy + ch <= gh; gy++) {
        for (let gx = 0; gx + cw <= gw; gx++) {
            let s = 0;
            for (let j = 0; j < ch; j++) {
                for (let i = 0; i < cw; i++) s += score[(gy + j) * gw + gx + i];
            }
            if (s > bestScore) { bestScore = s; bestX = gx * cell; bestY = gy * cell; }
        }
    }
    if (bestScore <= 0) return null; // 文字らしい場所が見つからない
    return cropOcrCanvas(canvas, Math.min(bestX, Math.max(0, width - pw)),
        Math.min(bestY, Math.max(0, height - ph)), pw, ph, 1);
}

// A panel is only considered on a relatively small selection. Keep its pixel
// analysis and its later recognition independent of the page segmentation mode.
const OCR_ILLUSTRATION_MAX_AREA = 900_000;

function getOcrIllustrationBands(mask, width, height) {
    const bands = [];
    for (let y = 0; y < height; y++) {
        let left = width, right = 0, count = 0;
        for (let x = 0; x < width; x++) {
            if (mask[y * width + x] !== 1) continue;
            left = Math.min(left, x);
            right = x + 1;
            count++;
        }
        if (count < 2) continue;
        const band = bands.at(-1);
        if (band && y - band.y1 <= 2) {
            band.x0 = Math.min(band.x0, left);
            band.x1 = Math.max(band.x1, right);
            band.y1 = y + 1;
        } else {
            bands.push({ x0: left, x1: right, y0: y, y1: y + 1 });
        }
    }
    return bands;
}

function getOcrIllustrationColumns(mask, stride, box, minGap) {
    const columns = [];
    for (let x = box.x0; x < box.x1; x++) {
        let count = 0;
        for (let y = box.y0; y < box.y1; y++) {
            if (mask[y * stride + x] === 1) count++;
        }
        if (!count) continue;
        const column = columns.at(-1);
        if (column && x - column.x1 < minGap) column.x1 = x + 1;
        else columns.push({ ...box, x0: x, x1: x + 1 });
    }
    return columns;
}

// A high-contrast heading can be printed on a solid banner. Identify the solid
// fill by area, and treat the interior of the banner as a separate text band.
function getOcrIllustrationBanners(mask, pixels, width, height) {
    const spans = [];
    for (let y = 0; y < height; y++) {
        let count = 0, runStart = 0, left = 0, right = 0;
        for (let x = 0; x < width; x++) {
            if (mask[y * width + x]) {
                count++;
                if (x + 1 - runStart > right - left) {
                    left = runStart;
                    right = x + 1;
                }
            } else {
                runStart = x + 1;
            }
        }
        if (count < width * 0.55) continue;
        const span = spans.at(-1);
        if (span?.y1 === y) {
            span.y1++;
            if (right - left > span.x1 - span.x0) Object.assign(span, { x0: left, x1: right, sampleY: y });
        } else {
            spans.push({ x0: left, x1: right, y0: y, y1: y + 1, sampleY: y });
        }
    }
    const banners = [];
    for (const span of spans) {
        const h = span.y1 - span.y0;
        if (h < 12 || h > height * 0.38 || span.x1 - span.x0 < width * 0.55) continue;
        const inset = Math.ceil(h * 0.25);
        let x0 = width, x1 = 0, y0 = height, y1 = 0;
        for (let y = span.y0 + 2; y < span.y1 - 2; y++) {
            for (let x = span.x0 + inset; x < span.x1 - inset; x++) {
                if (mask[y * width + x]) continue;
                x0 = Math.min(x0, x);
                x1 = Math.max(x1, x + 1);
                y0 = Math.min(y0, y);
                y1 = Math.max(y1, y + 1);
            }
        }
        const validHeading = x1 - x0 >= 8 && y1 - y0 >= 7;
        if (validHeading) {
            const i = (span.sampleY * width + span.x0 + inset) * 4;
            banners.push({ x0, x1, y0, y1, background: ocrPixelLuminance(pixels, i) });
        }
        // For projection only. Keep the source pixels for the heading crop.
        for (let y = span.y0; y < span.y1; y++) {
            mask.fill(0, y * width + span.x0, y * width + span.x1);
        }
    }
    return banners;
}

function ocrPixelLuminance(pixels, at) {
    return 0.299 * pixels[at] + 0.587 * pixels[at + 1] + 0.114 * pixels[at + 2];
}

function getOcrIllustrationComponents(mask, pixels, width, height) {
    const queue = new Int32Array(mask.length);
    const ids = new Int32Array(mask.length);
    const pigments = new Uint8Array(mask.length);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
        if (!mask[p]) continue;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const max = Math.max(r, g, b);
        // Channel order is stable along an antialiased stroke. It lets an
        // outline continue past a crossing made with a different pigment.
        pigments[p] = max - Math.min(r, g, b) < 8 ? 1 : max === r ? 2 : max === g ? 3 : 4;
    }
    const components = [];
    for (let p = 0; p < mask.length; p++) {
        if (!mask[p] || ids[p]) continue;
        const id = components.length + 1;
        const pigment = pigments[p];
        let count = 1, x0 = width, x1 = 0, y0 = height, y1 = 0;
        queue[0] = p;
        ids[p] = id;
        for (let i = 0; i < count; i++) {
            const at = queue[i], x = at % width, y = Math.floor(at / width);
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x + 1);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y + 1);
            for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
                for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
                    const next = ny * width + nx;
                    if (pigments[next] !== pigment || ids[next]) continue;
                    ids[next] = id;
                    queue[count++] = next;
                }
            }
        }
        components.push({ id, x0, x1, y0, y1, count });
    }
    return { components, ids };
}

function ocrIllustrationContains(outer, inner) {
    return inner.x0 > outer.x0 && inner.x1 < outer.x1 && inner.y0 > outer.y0 && inner.y1 < outer.y1;
}

function removeOcrIllustrationOutlines(mask, ids, components, width, height) {
    const outlines = new Set();
    const frames = [];
    for (const box of components) {
        const w = box.x1 - box.x0, h = box.y1 - box.y0;
        if (box.count > (w + h) * 8) continue;
        const rule = (w >= width * 0.4 && w >= h * 8 && w >= 26)
            || (h >= height * 0.45 && h >= w * 13 && h >= 26);
        const frame = w >= width * 0.55 && h >= height * 0.32 && box.count <= w * h * 0.13
            && components.some(shape => shape.y1 - shape.y0 >= h * 0.21
                && ocrIllustrationContains(box, shape)
                && components.some(label => label.count >= 12 && label.y0 >= shape.y1 + 4
                    && label.y1 - label.y0 <= h * 0.24 && ocrIllustrationContains(box, label)));
        // A crop can cut through a curved border that has no enclosed region
        // left. Its thin stroke then touches two of the selection edges.
        const cutFrame = w >= width * 0.28 && h >= 9 && box.count <= (w + h) * 2.25
            && (box.x0 === 0 || box.x1 === width) && (box.y0 === 0 || box.y1 === height)
            && w >= h * 1.7;
        const corner = w <= 8 && h <= 4 && (box.x0 === 0 || box.x1 === width)
            && (box.y0 === 0 || box.y1 === height);
        if (frame) frames.push(box);
        if (rule || frame || cutFrame || corner) outlines.add(box.id);
    }
    // A second outline may intersect the rectangle near its outer edges.
    // Retain the inner ink and exclude the tall, thin segments outside it.
    for (const box of components) {
        const w = box.x1 - box.x0, h = box.y1 - box.y0;
        if (box.count > (w + h) * 3) continue;
        const outsideSide = h >= height * 0.28 && w <= h * 0.58;
        const curvedCorner = w >= h * 1.7 && h >= 8;
        if (frames.some(frame => {
            if (outsideSide && box.y1 >= frame.y0 && box.y0 < frame.y1
                && ((box.x0 < frame.x0 - 3 && Math.abs(box.x1 - frame.x0) <= 4)
                    || (box.x1 > frame.x1 + 3 && Math.abs(box.x0 - frame.x1) <= 4))) return true;
            return curvedCorner && Math.abs(box.y1 - frame.y1) <= 4
                && w <= (frame.x1 - frame.x0) * 0.35
                && (Math.abs(box.x0 - frame.x0) <= 4 || Math.abs(box.x1 - frame.x1) <= 4);
        })) outlines.add(box.id);
    }
    for (let i = 0; i < mask.length; i++) {
        if (!outlines.has(ids[i])) continue;
        mask[i] = 2;
        // Adjacent antialias pixels can have a different pigment than the
        // frame core, especially after browser zoom or screenshot scaling.
        const x = i % width, y = Math.floor(i / width);
        for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
            for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
                const next = ny * width + nx;
                if (mask[next]) mask[next] = 2;
            }
        }
    }
    return components.filter(box => !outlines.has(box.id));
}

function matchOcrIllustrationCaptions(mask, width, drawing, caption, components) {
    const h = caption.y1 - caption.y0;
    const dh = drawing.y1 - drawing.y0;
    const gap = caption.y0 - drawing.y1;
    if (h < 8 || dh < h * 1.7 || dh > h * 8 || gap < h * 0.32 || gap > h * 2.8) return null;
    const labels = getOcrIllustrationColumns(mask, width, caption, h * 0.9);
    const shapes = getOcrIllustrationColumns(mask, width, drawing, dh * 0.46);
    if (!labels.length || labels.length > 10 || labels.length !== shapes.length) return null;
    for (let i = 0; i < labels.length; i++) {
        const label = labels[i], shape = shapes[i];
        const labelWidth = label.x1 - label.x0;
        const shapeWidth = shape.x1 - shape.x0;
        const centerDistance = Math.abs(label.x1 + label.x0 - shape.x1 - shape.x0) / 2;
        if (labelWidth < h || labelWidth > h * 12 || shapeWidth < dh * 0.48 || shapeWidth > dh * 2.5
            || centerDistance > h * 0.9) return null;
        // A heading and the text below can also be centered. Require a
        // connected stroke considerably larger than the letters in the caption.
        if (!components.some(box => box.x0 >= shape.x0 && box.x1 <= shape.x1
            && box.y0 >= shape.y0 - 2 && box.y1 <= shape.y1 + 2
            && box.x1 - box.x0 >= dh * 0.44 && box.y1 - box.y0 >= dh * 0.64)) return null;
    }
    return labels;
}

// Look for matching solid top and bottom margins around locally contrasting
// text. A tail or a surrounding outline may connect several boxes into one
// component, so connected-component bounds alone cannot separate them.
function findOcrCallouts(mask, pixels, width, bands) {
    const callouts = [];
    const body = [];
    for (const band of bands) {
        if (band.y1 - band.y0 < 30) {
            body.push(band);
            continue;
        }
        const strips = [];
        for (let y = band.y0; y < band.y1; y++) {
            for (let x = band.x0; x < band.x1;) {
                if (!mask[y * width + x]) { x++; continue; }
                const start = x;
                while (x < band.x1 && mask[y * width + x]) x++;
                const w = x - start;
                if (w < 48) continue;
                const prior = strips.find(s => s.y1 === y
                    && Math.abs(s.x0 - start) + Math.abs(s.x1 - x) < w * 0.15);
                if (prior) {
                    prior.y1++;
                    prior.x0 = Math.min(prior.x0, start);
                    prior.x1 = Math.max(prior.x1, x);
                } else {
                    if (strips.length >= 256) return null;
                    strips.push({ x0: start, x1: x, y0: y, y1: y + 1 });
                }
            }
        }
        const boxes = [];
        for (const top of strips) {
            if (top.y1 - top.y0 < 3) continue;
            const w = top.x1 - top.x0;
            const bottom = strips.findLast(s => s.y1 - s.y0 >= 3 && s.y0 - top.y1 >= 16
                && s.y1 - top.y0 < w && Math.abs(s.x0 - top.x0) + Math.abs(s.x1 - top.x1) < w * 0.12);
            if (!bottom) continue;
            const h = bottom.y1 - top.y0;
            const inset = Math.ceil(h * 0.09);
            const left = Math.max(top.x0, bottom.x0) + inset;
            const right = Math.min(top.x1, bottom.x1) - inset;
            const fill = ocrPixelLuminance(pixels, ((top.y1 - 1) * width + left) * 4);
            const lines = [];
            let contrast = 0;
            for (let y = top.y1; y < bottom.y0; y++) {
                let x0 = right, x1 = left, count = 0;
                for (let x = left; x < right; x++) {
                    if (Math.abs(ocrPixelLuminance(pixels, (y * width + x) * 4) - fill) < 64) continue;
                    x0 = Math.min(x0, x);
                    x1 = x + 1;
                    count++;
                }
                contrast += count;
                if (count < 2) continue;
                const last = lines.at(-1);
                if (last?.y1 === y) {
                    last.y1++;
                    last.x0 = Math.min(last.x0, x0);
                    last.x1 = Math.max(last.x1, x1);
                } else lines.push({ x0, x1, y0: y, y1: y + 1 });
            }
            if (lines.length < 2 || lines.length > 6 || contrast < w * h * 0.035 || contrast > w * h * 0.45
                || lines.some(l => l.y1 - l.y0 < 7 || l.x1 - l.x0 < l.y1 - l.y0)) continue;
            const box = { x0: Math.min(...lines.map(l => l.x0)), x1: Math.max(...lines.map(l => l.x1)),
                y0: lines[0].y0, y1: lines.at(-1).y1, background: fill, lineCount: lines.length };
            if (box.x0 <= left || box.x1 >= right || boxes.some(b => b.x0 < box.x1 && b.x1 > box.x0)) continue;
            boxes.push(box);
        }
        if (!boxes.length) {
            body.push(band);
            continue;
        }
        // A lone match cannot establish a column break. Do not discard a
        // partially detected neighbour by replacing the entire ink band.
        if (boxes.length < 2) return null;
        boxes.sort((a, b) => a.x0 - b.x0);
        const row = Math.min(...boxes.map(b => b.y0));
        if (boxes.some(b => b.y0 - row > (b.y1 - b.y0) / 2)) return null;
        for (const box of boxes) callouts.push({ ...box, row });
    }
    return callouts.length >= 2 ? { callouts, body } : null;
}

function findOcrIllustrationLayout(canvas) {
    const { width, height } = canvas;
    if (width < 36 || height < 32 || width * height > OCR_ILLUSTRATION_MAX_AREA) return null;
    const pixels = readOcrCanvasPixels(canvas);
    const background = estimateOcrBackgroundLuminance(canvas, pixels);
    const mask = new Uint8Array(width * height);
    for (let i = 0; i < mask.length; i++) {
        if (Math.abs(ocrPixelLuminance(pixels, i * 4) - background) >= OCR_INPUT_INK_CONTRAST) mask[i] = 1;
    }
    // Ordinary paragraphs have no wide gaps after a tall ink band. Use this
    // cheap gate before labeling connected components across the selection.
    const rough = getOcrIllustrationBands(mask, width, height);
    if (rough.length > 12 || !rough.some(box => box.y1 - box.y0 >= 25)) return null;

    const speech = findOcrCallouts(mask, pixels, width, rough);
    if (speech) return { panels: [], bands: speech.body, banners: speech.callouts, callouts: true, mask, background };
    const banners = getOcrIllustrationBanners(mask, pixels, width, height);
    const { components, ids } = getOcrIllustrationComponents(mask, pixels, width, height);
    const remaining = removeOcrIllustrationOutlines(mask, ids, components, width, height);
    const bands = [];
    for (const band of getOcrIllustrationBands(mask, width, height)) {
        const previous = bands.at(-1);
        const w = band.x1 - band.x0, h = band.y1 - band.y0;
        // A short underline within the drawing's horizontal bounds is part
        // of that drawing. Leave unrelated thin marks available to OCR.
        if (previous && h <= 4 && w >= h * 7 && band.y0 - previous.y1 <= 4
            && previous.y1 - previous.y0 >= 25 && band.x0 >= previous.x0 && band.x1 <= previous.x1) {
            previous.y1 = band.y1;
        } else {
            bands.push(band);
        }
    }
    const panels = [];
    for (let i = 1; i < bands.length; i++) {
        const labels = matchOcrIllustrationCaptions(mask, width, bands[i - 1], bands[i], remaining);
        if (labels) {
            panels.push({ drawing: bands[i - 1], caption: bands[i], labels });
            i++;
        }
    }
    if (panels.length) return { panels, bands, banners, mask, background };

    if (bands.length !== 1 || banners.length) return null;
    const [drawing] = bands;
    const w = drawing.x1 - drawing.x0, h = drawing.y1 - drawing.y0;
    if (w < 30 || h < 29 || w < h * 0.6 || w > h * 2.5) return null;
    // For an unlabelled diagram require an outer stroke and detached interior
    // detail. This avoids discarding words and narrow marks on geometry alone.
    const outlined = remaining.some(box => box.x1 - box.x0 >= w * 0.83 && box.y1 - box.y0 >= h * 0.8
        && box.count <= w * h * 0.23 && remaining.some(inner => inner.count >= 12
            && ocrIllustrationContains(box, inner)));
    return outlined ? { drawing, mask, background } : null;
}

function cropOcrIllustrationText(source, box, background, scale) {
    // Keep the low-contrast antialias pixels just outside the projection.
    // The caption/drawing gap is at least twice this inset.
    const halo = Math.min(3, Math.floor((box.y1 - box.y0) * 0.15));
    const x0 = Math.max(0, box.x0 - halo), x1 = Math.min(source.width, box.x1 + halo);
    const y0 = Math.max(0, box.y0 - halo), y1 = Math.min(source.height, box.y1 + halo);
    const cropped = cropOcrCanvas(source, x0, y0, x1 - x0, y1 - y0, scale);
    const margin = Math.max(OCR_INPUT_PAD_PX, Math.round(5 * scale));
    return padOcrCanvas(cropped, { left: margin, top: margin, right: margin, bottom: margin }, background);
}

function eraseOcrIllustrationOutlines(canvas, mask, background) {
    const out = createOcrCanvas(canvas.width, canvas.height);
    const ctx = out.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0);
    const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
        if (mask[p] !== 2) continue;
        image.data[i] = image.data[i + 1] = image.data[i + 2] = background;
    }
    ctx.putImageData(image, 0, 0);
    return out;
}

function gridTextBands(mask, width, x0, y0, x1, y1) {
    const bands = [];
    for (let y = y0; y < y1; y++) {
        let count = 0, first = x1, last = x0;
        for (let x = x0; x < x1; x++) {
            if (!mask[y * width + x]) continue;
            first = Math.min(first, x);
            last = Math.max(last, x);
            count++;
        }
        if (count < 2) continue;
        const band = bands.at(-1);
        if (!band || y > band.y1 + 1) {
            bands.push({ y0: y, y1: y + 1, x0: first, x1: last + 1 });
        } else {
            band.y1 = y + 1;
            band.x0 = Math.min(band.x0, first);
            band.x1 = Math.max(band.x1, last + 1);
        }
    }
    return bands;
}

// 見出しを含まない場合は、横線を除いた全行を貫く空白を使う。
// 文字間の空白を列と誤認しないよう、列最小幅以上の空白と各列の左揃えを要求する。
function findGridBody(mask, width, height, rows) {
    if (rows.length < 4) return null;
    const occupied = new Uint8Array(width);
    const ranges = [];
    let top = 0;
    for (const row of [...rows, { lo: height }]) {
        if (row.lo - top >= 16) {
            ranges.push([top, row.lo]);
            for (let y = top; y < row.lo; y++) {
                for (let x = 0; x < width; x++) occupied[x] |= mask[y * width + x];
            }
        } else if (mask.subarray(top * width, row.lo * width).includes(1)) return null;
        top = row.hi;
    }
    if (ranges.length < 4) return null;
    const cols = [0];
    for (let x = 0; x < width;) {
        if (occupied[x]) { x++; continue; }
        const left = x;
        while (x < width && !occupied[x]) x++;
        if (left && x < width && x - left >= 24) cols.push(Math.floor((left + x) / 2));
    }
    if (cols.length < 3 || cols.length > 12) return null;
    cols.push(width);
    const boxes = [];
    for (const [y0, y1] of ranges) {
        for (let i = 1; i < cols.length; i++) {
            const bands = gridTextBands(mask, width, cols[i - 1], y0, cols[i], y1);
            if (!bands.length || bands.some(b => b.y1 - b.y0 < 6)) return null;
            const first = boxes[i - 1]?.bands[0];
            if (first && Math.abs(first.x0 - bands[0].x0) > 3) return null;
            boxes.push({ bands });
        }
    }
    if (!boxes.some(b => b.bands.length > 1)) return null;
    return { boxes, background: 255, titleCount: 0, headerGrid: true };
}

// 見出しにだけ縦罫線のある表。列を延長できるのは、薄い横線で
// 行を特定でき、全行で同じ位置に列間の空白がある場合に限る。
function findHeaderGrid(pixels, mask, width, height) {
    if (width < 200 || height < 60) return null;
    // 縮小表示で縦線の濃さが白地から30階調まで低下した。
    // 文字のインク判定には使わず、揃った縦線だけを探す。
    const lines = new Uint8Array(mask.length);
    for (let i = 0; i < mask.length; i++) {
        lines[i] = pixels[4 * i + 3] === 255 && pixels[4 * i + 1] < 231 ? 1 : 0;
    }
    const groups = [];
    forEachOcrInkRun(lines, width, height, false, (start, end, x) => {
        if (end - start < 24 || start > height / 3 || end > height / 2) return;
        let group = groups.find(g => Math.abs(g.start - start) <= 2 && Math.abs(g.end - end) <= 2);
        if (!group) {
            if (groups.length >= 64) return;
            group = { start, end, cols: [] };
            groups.push(group);
        }
        if (!group.cols.length || x - group.cols.at(-1) > 3) group.cols.push(x);
    });
    const header = groups.find(({ cols }) => cols.length >= 4 && cols.length <= 13
        && cols.at(-1) - cols[0] >= width * 0.85)
        ?? groups.find(g => g.cols.length >= 2 && g.cols.length <= 13);
    const { start, end } = header ?? { start: 0, end: 3 };
    // 表の一部分では外枠が選択に入らない。両側の文字を含める仮の列は
    // 見出しと本文の双方に文字があり、内部の縦線と列間の空白が一致するときだけ使う。
    const cols = header ? header.cols.slice() : [0, width];
    const hasLabel = (x0, x1) => x1 - x0 >= 24 && gridTextBands(mask, width, x0, start, x1, end)
        .some(b => b.y1 - b.y0 >= 6);
    if (header && hasLabel(0, cols[0] - 2)) cols.unshift(0);
    if (header && hasLabel(cols.at(-1) + 3, width)) cols.push(width);
    if (header && (cols.length < 4 || cols.length > 13 || cols.at(-1) - cols[0] < width * 0.85)) return null;
    const clipped = header && cols.length !== header.cols.length;
    const left = cols[0], right = cols.at(-1);
    // 横罫線は背景との差が10階調しかない箇所がある。上下の背景と
    // 比べ、見出しの幅の9割以上で暗くなる行だけを使う。
    const rows = [];
    const offset = 3 * width * 4;
    for (let y = end; y < height - 1; y++) {
        // 選択下端から3px以内の罫線には、残っている背景だけを使う。
        const below = Math.min(offset, (height - 1 - y) * width * 4);
        let count = 0;
        for (let x = left; x < right; x++) {
            const i = 4 * (y * width + x) + 1;
            const darker = pixels[i] + 6;
            if (darker < pixels[i - offset] && darker < pixels[i + below]) count++;
            else if (count + right - x - 1 < (right - left) * 0.9) break;
        }
        if (count < (right - left) * 0.9) continue;
        if (rows.length && y <= rows.at(-1).hi + 1) rows.at(-1).hi = y + 1;
        else rows.push({ lo: y, hi: y + 1 });
    }
    if (!rows.length || rows.length > 12) return null;
    if (!header) return findGridBody(mask, width, height, rows);
    if (rows[0].lo - end > 16) return null;
    const partial = clipped || rows.length < 4;
    // 表の左右に別の文章があると、列の範囲外の文章を落としてしまう。
    for (let y = end; y < height; y++) {
        // 列の途中まで囲むと、確定済みの横罫線だけは列の外へ続く。
        if (rows.some(row => row.lo <= y && y < row.hi)) continue;
        const offset = y * width;
        if (mask.subarray(offset + Math.min(width, right + 4), offset + width).includes(1)) return null;
        // 選択用の丸印を含む表では、左余白に小さな印が1行につき1つだけある。
        if (left > end - start + 4 && mask.subarray(offset, offset + left - (end - start)).includes(1)) return null;
    }
    const title = gridTextBands(mask, width, 0, 0, width, start - 3);
    const boxes = title.filter(band => band.y1 - band.y0 >= 6).map(band => ({ bands: [band] }));
    const titleCount = boxes.length;
    if (partial && titleCount) return null;
    for (let r = 0; r <= rows.length; r++) {
        // 下罫線まで囲んだとき、線の下に文字がなければ次の行はない。
        // 途中で切れた文字がある場合は表として採用せず、通常の認識に戻す。
        if (r === rows.length && height - rows.at(-1).hi < 16
            && !mask.subarray(rows.at(-1).hi * width).includes(1)) break;
        const y0 = r ? rows[r - 1].hi + 2 : Math.max(0, start - 3);
        const y1 = (rows[r]?.lo ?? height) - 2;
        if (y1 - y0 < 16 || y1 - y0 > 3 * (end - start)) return null;
        const before = boxes.length;
        for (let i = 1; i < cols.length; i++) {
            const x = cols[i - 1], next = cols[i];
            if (next - x < 24) return null;
            if (r) {
                for (let y = y0; y < y1; y++) {
                    if (mask[y * width + x]) return null;
                }
            }
            const bands = gridTextBands(mask, width, x + 3, y0, next - 2, y1)
                .filter(band => band.y1 - band.y0 >= 6);
            if (partial && !bands.length && (!r || rows.length < 4)) return null;
            if (bands.length) boxes.push({ bands });
        }
        // 部分選択の端では、短い横棒だけの欄が続いて文字のある欄が2つになる。
        if (boxes.length - before < (clipped && r && rows.length >= 4 ? 2 : 3)) return null;
        // 横線が1本抜けると全列で大きな空白を挟む2行が同じセルに入る。
        if (partial && boxes.slice(before).every(({ bands }) => bands.some((line, i) =>
            i && line.y0 - bands[i - 1].y1 > line.y1 - line.y0))) return null;
    }
    if (partial && boxes.length === titleCount + cols.length - 1) return null;
    return { boxes, background: 255, titleCount, headerGrid: true };
}

function findScaledHeaderGrid(canvas) {
    const { width, height } = canvas;
    // 大きい表は元寸で検出しても行を並べた認識画像が200万画素を超える。
    // 検査用の画像だけを既存の認識幅（2000 / 1.5）と走査予算に収める。
    if (width <= height) return null;
    const scale = Math.min(2000 / 1.5 / width, Math.sqrt(OCR_ILLUSTRATION_MAX_AREA / (width * height)));
    if (height * scale < 60) return null;
    const { canvas: source, ctx } = createSmoothOcrCanvas(Math.floor(width * scale), Math.floor(height * scale), true);
    ctx.drawImage(canvas, 0, 0, source.width, source.height);
    const grid = findGridWithinBudget(source);
    return grid?.headerGrid ? { ...grid, source } : null;
}

// 同じ高さに並んだ枠の内側だけを読む。枠間は水平な軸と片側の矢尻を
// 確認できた場合だけ除外し、枝分かれや注釈のある図は通常認識に残す。
function findLinkedBoxes(mask, width, span) {
    const { x0, x1, y0, y1 } = span;
    const top = mask.subarray(y0 * width + x0, y0 * width + x1);
    if (!top[0] || !top.at(-1) || !top.includes(0)) return null;
    const boxes = [];
    let direction;
    for (let x = x0; x < x1;) {
        const start = x;
        while (x < x1 && top[x - x0]) x++;
        if (x - start < 24 || boxes.length >= 12) return null;
        for (let i = start; i < x; i++) if (!mask[(y1 - 1) * width + i]) return null;
        for (let y = y0; y < y1; y++) {
            if (!mask[y * width + start] || !mask[y * width + x - 1]) return null;
        }
        const pad = OCR_RULE_MAX_THICKNESS_PX + 1;
        const bands = gridTextBands(mask, width, start + pad, y0 + pad, x - pad, y1 - pad);
        if (!bands.length || bands.some(b => b.y1 - b.y0 < 6 || b.x1 - b.x0 < b.y1 - b.y0)) return null;
        boxes.push({ bands });
        if (x === x1) break;
        const gap = x;
        while (x < x1 && !top[x - x0]) x++;
        const [arrow, extra] = gridTextBands(mask, width, gap, y0, x, y1);
        if (!arrow || extra || arrow.x1 - arrow.x0 < 2 * (arrow.y1 - arrow.y0)) return null;
        const center = (arrow.y0 + arrow.y1) >> 1;
        // 線端の結合で矢尻の先が中心から線幅分ずれることがある。
        let continuous = false;
        for (let y = Math.max(arrow.y0, center - pad); y < Math.min(arrow.y1, center + pad); y++) {
            if (!mask.subarray(y * width + arrow.x0, y * width + arrow.x1).includes(0)) continuous = true;
        }
        if (!continuous) return null;
        const mid = (arrow.x0 + arrow.x1) >> 1;
        const shaft = (a, b) => {
            const [line, next] = gridTextBands(mask, width, a, y0, b, y1);
            return !!line && !next && line.y1 - line.y0 <= pad && line.x0 === a && line.x1 === b;
        };
        const left = shaft(arrow.x0, mid), right = shaft(mid, arrow.x1);
        const step = left ? 1 : -1;
        if (left === right || (direction && direction !== step)) return null;
        direction = step;
    }
    return direction < 0 ? boxes.reverse() : boxes;
}

// 棒とラベルの対応を必須にする。軸上に数値や別の文字があれば除外しない。
function matchesSolidBars(mask, width, drawing, columns) {
    const { x0, x1, y0, y1 } = drawing;
    let end = y1;
    while (end > y0 && !mask.subarray((end - 1) * width + x0, (end - 1) * width + x1).includes(0)) end--;
    const bars = getOcrIllustrationColumns(mask, width, { ...drawing, y1: end }, 1);
    return bars.length === columns.length && bars.every(({ x0, x1 }, i) => {
        const label = columns[i], h = label.y1 - label.y0;
        if (x1 - x0 < h || Math.abs(x0 + x1 - label.x0 - label.x1) > 2 * h) return false;
        let y = y0;
        while (y < end && !mask[y * width + x0]) y++;
        if (end - y < h) return false;
        for (let j = y0; j < end; j++) {
            if (mask.subarray(j * width + x0, j * width + x1).includes(j < y ? 1 : 0)) return false;
        }
        return true;
    });
}

// 部分選択では左右どちらの列も選択外になり得る。列数ではなく、
// 折返しと隣の単行の縦中央、または離れた短いラベルの配置で判定する。
function findSingleGridRow(mask, width, height) {
    if (width <= height) return null;
    const spans = gridTextBands(mask, width, 0, 0, width, height);
    // 全幅の細い上下罫線は列間の空白をふさぐ。文字や部分的な線は除外しない。
    const rule = band => band && band.y1 - band.y0 < 6
        && !mask.subarray(band.y0 * width, band.y1 * width).includes(0);
    if (rule(spans[0])) spans.shift();
    if (rule(spans.at(-1))) spans.pop();
    if (!spans.length || spans.length > 2) return null;
    const row = spans.at(-1);
    const columns = getOcrIllustrationColumns(mask, width, row, 24);
    const result = boxes => ({ boxes, singleRow: true, background: 255, titleCount: 0, headerGrid: true });
    if (columns.length === 1 && spans.length === 1) {
        const linked = findLinkedBoxes(mask, width, row);
        return linked ? result(linked) : null;
    }
    if (columns.length < 2 || columns.length > 12) return null;
    const boxes = [];
    const middle = (row.y0 + row.y1) / 2;
    let wrapped = false, single = false;
    for (const { x0, x1, y0, y1 } of columns) {
        const bands = gridTextBands(mask, width, x0, y0, x1, y1);
        if (!bands.length || bands.length > 2 || bands.some(b => b.y1 - b.y0 < 6)) return null;
        const [a, b] = bands;
        // 実測では各列の中心のずれは1px未満。見出しなしの表と同じ3pxの
        // 許容範囲で、別の行の文字や折返しに見える字下げを拒否する。
        if (Math.abs((a.y0 + bands.at(-1).y1) / 2 - middle) > 3) return null;
        if (b) {
            if (Math.abs(a.x0 - b.x0) > 3 || b.y0 - a.y1 > a.y1 - a.y0) return null;
            wrapped = true;
        } else single = true;
        boxes.push({ bands });
    }
    if (!single) return null;
    // 折返しの証拠がないときは、空白が字高の倍以上ある独立ラベルだけを分ける。
    const h = row.y1 - row.y0;
    if (!wrapped && columns.some((c, i) => c.x1 - c.x0 < 2 * h || c.x1 - c.x0 > 12 * h
        || !mask.subarray(c.y0 * width + c.x0, c.y0 * width + c.x1).includes(0)
        || (i && c.x0 - columns[i - 1].x1 < 2 * h))) return null;
    if (spans.length === 2) {
        const first = spans[0];
        if (wrapped) {
            // 見出しの余白は本文と独立している。中心が先頭列に収まり、
            // 列をまたがない単独の見出しだけを先に読む。
            if ((first.x0 + first.x1) / 2 < row.x0 || first.x1 > columns[0].x1
                || getOcrIllustrationColumns(mask, width, first, 24).length !== 1
                || row.y0 - first.y1 < first.y1 - first.y0) return null;
            boxes.unshift({ bands: [first] });
        } else if (!matchesSolidBars(mask, width, first, columns)) return null;
    }
    const heights = boxes.flatMap(box => box.bands.map(b => b.y1 - b.y0));
    if (Math.max(...heights) > Math.min(...heights) * 2) return null;
    return result(boxes);
}

// 閉じた枠と直線の矢印からなる図だけを対象にする。外側に注釈がある場合や
// 線が交差する場合に、文字を捨てたり結線を推測したりしない。
function findFlowDiagram(mask, width, height) {
    const first = mask.indexOf(1);
    if (first < 0 || first % width + 24 > width || mask.subarray(first, first + 24).includes(0)) return null;
    const remaining = mask.slice();
    const nodes = [], arrows = [];
    const pad = OCR_RULE_MAX_THICKNESS_PX + 1;
    // 矢尻の先が枠に接する場合があるので、連結成分を調べる前に四辺を検証する。
    for (let i = first; i < mask.length; i++) {
        if (!remaining[i] || remaining[i - width] || (i % width && remaining[i - 1])) continue;
        const x0 = i % width, y0 = Math.floor(i / width);
        let x1 = x0, y1 = y0;
        while (x1 + 1 < width && remaining[y0 * width + x1 + 1]) x1++;
        if (x1 - x0 + 1 < 24) continue;
        while (y1 + 1 < height && remaining[(y1 + 1) * width + x0] && remaining[(y1 + 1) * width + x1]) y1++;
        if (y1 - y0 + 1 < 2 * pad + 6 || remaining.subarray(y1 * width + x0, y1 * width + x1 + 1).includes(0)) continue;
        if (nodes.length >= 12) return null;
        const bands = gridTextBands(mask, width, x0 + pad, y0 + pad, x1 + 1 - pad, y1 + 1 - pad);
        if (!bands.length || bands.some(b => b.y1 - b.y0 < 6)) return null;
        nodes.push({ x0, x1, y0, y1, bands, incoming: 0, next: [] });
        for (let y = y0; y <= y1; y++) remaining.fill(0, y * width + x0, y * width + x1 + 1);
    }
    if (nodes.length < 2) return null;
    const queue = new Int32Array(mask.length);
    for (let i = first; i < mask.length; i++) {
        if (!remaining[i]) continue;
        const y0 = Math.floor(i / width);
        let x0 = i % width, x1 = x0, y1 = y0;
        let count = 1;
        queue[0] = i;
        remaining[i] = 0;
        for (let j = 0; j < count; j++) {
            const x = queue[j] % width, y = Math.floor(queue[j] / width);
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y1 = Math.max(y1, y);
            for (let r = Math.max(0, y - 1); r <= Math.min(height - 1, y + 1); r++) {
                for (let c = Math.max(0, x - 1); c <= Math.min(width - 1, x + 1); c++) {
                    const k = r * width + c;
                    if (!remaining[k]) continue;
                    queue[count++] = k;
                    remaining[k] = 0;
                }
            }
        }
        const w = x1 - x0 + 1, h = y1 - y0 + 1;
        if (arrows.length >= 24) return null;
        const vertical = h > w;
        const length = Math.max(w, h), span = Math.min(w, h);
        // 軸が数画素だけ残ると縦横比は逆転する。選択端と枠の中心で方向を決める。
        if (count > 1 && count === w * h && nodes.some(n => {
            const near = gap => gap > 0 && gap <= 2 * pad;
            const atTopOrBottom = (!y0 && near(n.y0 - y1)) || (y1 === height - 1 && near(y0 - n.y1));
            const atLeftOrRight = (!x0 && near(n.x0 - x1)) || (x1 === width - 1 && near(x0 - n.x1));
            return (atTopOrBottom && w <= pad && Math.abs(x0 + x1 - n.x0 - n.x1) <= pad)
                || (atLeftOrRight && h <= pad && Math.abs(y0 + y1 - n.y0 - n.y1) <= pad);
        })) continue;
        if (length < 2 * span || span <= pad) return null;
        // 軸を横向きに見て、片端だけが上下に広がることを確認する。
        const ink = (u, v) => vertical ? mask[(y0 + u) * width + x0 + v] : mask[(y0 + v) * width + x0 + u];
        const middle = span >> 1;
        let axis = false, start = false, end = false;
        for (let v = 0; v < span; v++) {
            let full = true;
            for (let u = 0; u < length; u++) {
                if (!ink(u, v)) full = false;
                else if (Math.abs(v - middle) >= pad) {
                    if (u < length / 2) start = true;
                    else end = true;
                }
            }
            if (full && Math.abs(v - middle) < pad) axis = true;
        }
        if (!axis || start === end) return null;
        // T字の端子や太い終端は矢尻ではない。先端は両翼より先に出る。
        const tip = start ? 0 : length - 1;
        for (let v = 0; v < span; v++) {
            if (Math.abs(v - middle) >= pad && ink(tip, v)) return null;
        }
        arrows.push({ x0, x1, y0, y1, vertical, start, span });
    }
    if (arrows.length < nodes.length - 1) return null;
    for (const arrow of arrows) {
        const { vertical, start, span } = arrow;
        const [lo, hi, a, b] = vertical ? ["y0", "y1", "x0", "x1"] : ["x0", "x1", "y0", "y1"];
        const aligned = nodes.filter(n => Math.abs(n[a] + n[b] - arrow[a] - arrow[b]) <= 2 * pad);
        const left = aligned.filter(n => n[hi] < arrow[lo] && arrow[lo] - n[hi] <= span);
        const right = aligned.filter(n => n[lo] > arrow[hi] && n[lo] - arrow[hi] <= span);
        if (left.length !== 1 || right.length !== 1) return null;
        const [from, to] = start ? [right[0], left[0]] : [left[0], right[0]];
        if (from.next.includes(to)) return null;
        from.next.push(to);
        to.incoming++;
    }
    // 分岐は同じ深さの枠を画面順に、合流先は全ての入力を読んだ後に一度だけ読む。
    const boxes = [];
    while (boxes.length < nodes.length) {
        const level = nodes.filter(n => !n.incoming);
        if (!level.length || (!boxes.length && level.length !== 1)) return null;
        for (const n of level) {
            boxes.push({ bands: n.bands });
            n.incoming = -1;
            for (const to of n.next) to.incoming--;
        }
    }
    return { boxes, background: 255, titleCount: 0, headerGrid: true };
}


// アイコンの横の短い語や、上下交互の説明は、全幅の行として認識すると
// 語が落ちたり隣の折返しと混ざったりする。元の階調は認識用に残し、
// 色付きの縁や接続線を除いた配置だけで図と文字の対応を確認する。
function findIconLabels(pixels, width, height) {
    if (height < 48 || width < 100) return null;
    // 文字だけの白黒ページに追加の全画面走査をかけない。
    let colored = 0;
    for (let i = 0; i < pixels.length; i += 16) {
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        if (pixels[i + 3] === 255 && Math.max(r, g, b) - Math.min(r, g, b) >= 54) colored++;
        if (colored >= width / 8) break;
    }
    if (colored < width / 8) return null;
    // 暗い有彩色の線画は原寸では残るが、縮小や圧縮により彩度が変わる。
    // 最初の対応付けが成立しなければ、明度だけでも同じ配置条件を検査する。
    return iconLabelMaskLayout(pixels, width, height, true) || iconLabelMaskLayout(pixels, width, height, false);
}

function iconLabelMaskLayout(pixels, width, height, neutral) {
    const mask = new Uint8Array(width * height);
    for (let p = 0, i = 0; p < mask.length; p++, i += 4) {
        if (pixels[i + 3] !== 255) continue;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const hi = Math.max(r, g, b), chroma = hi - Math.min(r, g, b);
        // ClearType の黒い縦画には赤・青の成分が残る。
        if (hi < 150 && (!neutral || chroma < 54 || g < 64)) mask[p] = 1;
    }
    // 縮小された点線の孤立画素が、隣り合う語の空白をふさぐ。
    for (let p = 0; p < mask.length; p++) {
        if (mask[p] && !mask[p - 1] && !mask[p + 1] && !mask[p - width] && !mask[p + width]) mask[p] = 0;
    }
    forEachOcrInkRun(mask, width, height, true, (start, end, y) => {
        if (end - start >= 96) mask.fill(0, y * width + start, y * width + end);
    });
    return matchIconLabels(mask, width, height);
}

function matchIconLabels(mask, width, height) {
    const w = b => b.x1 - b.x0;
    const h = b => b.y1 - b.y0;
    const items = [];
    const rows = gridTextBands(mask, width, 0, 0, width, height);
    for (const row of rows) {
        if (h(row) < 10) continue;
        // 拡大時は一つの説明内にも10px以上の空白ができる。
        const gap = Math.max(10, Math.min(22, Math.round(h(row) * 0.21)));
        for (const col of getOcrIllustrationColumns(mask, width, row, gap)) {
            if (w(col) < 12) continue;
            const bands = gridTextBands(mask, width, col.x0, row.y0, col.x1, row.y1);
            // 線画の上部と本体が数画素だけ離れる場合がある。折返した文字行は連結しない。
            for (let i = 1; i < bands.length; i++) {
                const a = bands[i - 1], b = bands[i];
                if (b.y0 - a.y1 <= 5 && w(col) <= (b.y1 - a.y0) * 1.4 && Math.max(h(a), h(b)) >= 26) {
                    b.y0 = a.y0;
                    b.x0 = Math.min(a.x0, b.x0);
                    b.x1 = Math.max(a.x1, b.x1);
                    a.y1 = a.y0;
                }
            }
            for (const b of bands) {
                if (w(b) < 12 || h(b) < 10) continue;
                let ink = 0, wideRows = 0;
                for (let y = b.y0; y < b.y1; y++) {
                    let left = b.x1, right = b.x0;
                    for (let x = b.x0; x < b.x1; x++) {
                        if (!mask[y * width + x]) continue;
                        left = Math.min(left, x);
                        right = x;
                        ink++;
                    }
                    if (right - left > w(b) / 2) wideRows++;
                }
                // 破線の矢印は軸の数行しか両端まで届かない。
                if (w(b) > 4 * h(b) && wideRows * 3 < h(b) * 2) continue;
                if (ink < w(b) * h(b) * 0.05) continue;
                items.push(b);
                if (items.length > 64) return null;
            }
        }
    }
    return orderIconLabels(items, height);
}

function orderIconLabels(items, height) {
    const w = b => b.x1 - b.x0;
    const h = b => b.y1 - b.y0;
    const cx = b => (b.x0 + b.x1) / 2;
    const cy = b => (b.y0 + b.y1) / 2;
    const labels = items.filter(b => w(b) >= 1.65 * h(b));
    if (labels.length < 2) return null;
    const sizes = labels.map(h).sort((a, b) => a - b);
    const size = sizes[Math.floor(sizes.length / 2)];
    const icons = items.filter(b => h(b) >= 1.65 * size && w(b) >= 0.5 * h(b) && w(b) < 1.65 * h(b));
    if (icons.length < 2 || icons.length > 12 || labels.some(b => h(b) < size * 0.65 || h(b) > size * 1.4)) return null;

    const result = boxes => ({ boxes, headerGrid: true, titleCount: 0, background: 255 });
    // 横にある見出しは図と縦中央が一致する。複数段は上段から、同じ段は左から。
    const adjacent = [];
    const pending = new Set(labels);
    for (const icon of icons) {
        const matches = labels.filter(b => b.x0 > icon.x1 && b.x0 - icon.x1 <= size * 3
            && Math.abs(cy(b) - cy(icon)) <= size / 2);
        if (matches.length !== 1 || !pending.delete(matches[0])) break;
        adjacent.push({ bands: matches });
    }
    if (adjacent.length === icons.length) {
        if (!pending.size) return result(adjacent);
        const [caption] = pending;
        const left = Math.min(...icons.map(b => b.x0));
        const right = Math.max(...adjacent.map(box => box.bands[0].x1));
        if (pending.size === 1 && caption.y0 > Math.max(...icons.map(b => b.y1))
            && Math.abs(cx(caption) - (left + right) / 2) <= (right - left) / 6) {
            return result([...adjacent, { bands: [caption] }]);
        }
        return null;
    }
    // 折返した各行が同じ図を中心として並び、全ての図に一つずつ
    // 説明がある場合のみ、上付きと下付きを区別せず左から読む。
    // 図の真上に載る小さな状態マークには独立した説明がない。
    const columns = icons.filter(mark => !icons.some(icon => mark.y1 < icon.y0
        && icon.y0 - mark.y1 <= 2 * size && h(mark) < h(icon) * 0.6
        && mark.x0 >= icon.x0 && mark.x1 <= icon.x1));
    if (columns.length < 2) return null;
    columns.sort((a, b) => a.x0 - b.x0);
    if (columns.some((b, i) => i && b.x0 <= columns[i - 1].x1)) return null;
    const boxes = columns.map(() => ({ bands: [] }));
    const top = Math.min(...columns.map(b => b.y0));
    const heading = [];
    for (const label of labels) {
        const i = columns.findIndex(icon => Math.abs(cx(label) - cx(icon)) < size);
        if (i >= 0) {
            boxes[i].bands.push(label);
        } else if (label.y1 < top - size && label.x0 >= columns[0].x0 && label.x1 <= columns.at(-1).x1) {
            heading.push(label);
        } else {
            // 破線上の小さな記号は図の間に収まり、下の各列の字高よりも小さい。
            const between = columns.some((a, j) => j && columns[j - 1].x1 < label.x0 && label.x1 < a.x0
                && label.y0 >= a.y0 && label.y1 <= a.y1);
            if (!between || h(label) >= 0.8 * size) return null;
        }
    }
    for (const [i, { bands }] of boxes.entries()) {
        const icon = columns[i];
        if (bands.length < 2 || bands.length > 6) return null;
        bands.sort((a, b) => a.y0 - b.y0);
        if (!(bands.at(-1).y1 < icon.y0 || bands[0].y0 > icon.y1)
            || bands.some((b, j) => j && (b.y0 < bands[j - 1].y1 || b.y0 - bands[j - 1].y1 > size))) return null;
    }
    if (heading.length > 1) return null;
    if (heading.length) boxes.unshift({ bands: heading });
    // 字高12～13pxの折返しでは上下1pxだけだと濁点の誤認・重複が出た。
    // 文字帯の外側を最大3px残す。隣の行の画素は含めない。
    for (const { bands } of boxes) {
        const margin = bands.length > 1 && size <= 13 ? 3 : 1;
        let previousEnd = 0;
        for (const [i, b] of bands.entries()) {
            b.y0 = Math.max(previousEnd, b.y0 - margin);
            previousEnd = b.y1;
            b.y1 = Math.min(bands[i + 1]?.y0 ?? height, b.y1 + margin);
        }
    }
    // 小さな本文に合わせた倍率では英字の大文字と小文字が混ざるため、表題は別に照合する。
    return { ...result(boxes), titleCount: heading.length };
}

function findOcrGrid(canvas, evidence) {
    const { width, height } = canvas;
    // 文字帯の最小高さ6pxが2本、帯を分ける空白が2px必要。
    if (width < 100 || height < 14) return null;
    if (width * height > OCR_ILLUSTRATION_MAX_AREA) return findScaledHeaderGrid(canvas);
    return findGridWithinBudget(canvas, evidence);
}

// 全幅の認識では、複数行のセルと隣のセルが確信度90以上でも混線する。
// 原画像から閉じた格子を確認し、上下の本文も独立した領域に残す。
function findGridWithinBudget(canvas, evidence) {
    const { width, height } = canvas;
    const pixels = readOcrCanvasPixels(canvas);
    const { mask, background } = buildOcrInkMask(pixels, width, height);
    if (height >= 60) {
        const grid = findClosedGrid(mask, width, height, background, evidence)
            || (background ? findHeaderGrid(pixels, mask, width, height) : null);
        if (grid) return grid;
    }
    return background ? findSingleGridRow(mask, width, height) || findFlowDiagram(mask, width, height)
        || findIconLabels(pixels, width, height) : null;
}

function findClosedGrid(mask, width, height, background, evidence) {
    const rules = (horizontal, minLength) => {
        const lines = [];
        // 拡大表示で外枠の途中の1画素が背景色になっても、同じ走査線の
        // 隣り合う2区間だけをつなぐ。文字抽出用のマスクは変更しない。
        let lastLine = -1, lastStart, lastEnd;
        forEachOcrInkRun(mask, width, height, horizontal, (start, end, line) => {
            const from = line === lastLine && start === lastEnd + 1 ? lastStart : start;
            lastLine = line;
            lastStart = start;
            lastEnd = end;
            if (end - from < minLength) return;
            start = from;
            const prev = lines.at(-1);
            if (prev && (prev.hi === line || prev.hi === line + 1)) {
                prev.hi = line + 1;
                prev.start = Math.min(prev.start, start);
                prev.end = Math.max(prev.end, end);
            } else lines.push({ lo: line, hi: line + 1, start, end });
        });
        return lines.filter(line => line.hi - line.lo <= OCR_RULE_MAX_THICKNESS_PX + 1);
    };
    const rows = rules(true, width * 0.55);
    if (rows.length < 3 || rows.length > 13) return null;
    const top = rows[0].lo, bottom = rows.at(-1).hi;
    if (bottom - top < height * 0.45) return null;
    const cols = rules(false, (bottom - top) * 0.9);
    // 片側の外枠が開いていても、全横線の端と列間の線が揃い、
    // 全区画に文字があれば、横線の端を幅ゼロの外枠として検査できる。
    if (cols.length >= 2 && cols.length * (rows.length - 1) <= 64
        && cols.every(c => Math.abs(c.start - top) <= 3 && Math.abs(c.end - bottom) <= 3)
        && rows.every(r => Math.abs(r.start - rows[0].start) <= 3 && Math.abs(r.end - rows[0].end) <= 3)) {
        const edges = cols.map(c => c.lo);
        const first = rows[0].start, last = rows[0].end;
        if (Math.abs(cols[0].lo - first) <= 3 && last - cols.at(-1).hi >= 20) edges.push(last);
        else if (Math.abs(cols.at(-1).hi - last) <= 3 && cols[0].lo - first >= 20) edges.unshift(first);
        if (edges.length > cols.length && rows.slice(1).every((row, i) =>
            edges.slice(1).every((x, j) => x - edges[j] >= 20 &&
                gridTextBands(mask, width, edges[j] + 3, rows[i].hi, x - 2, row.lo)
                    .some(b => b.y1 - b.y0 >= 6)))) {
            if (evidence) evidence.openTable = true;
            const boundary = { start: top, end: bottom };
            if (edges[0] === first && first < cols[0].lo - 3) cols.unshift({ ...boundary, lo: first, hi: first });
            else cols.push({ ...boundary, lo: last, hi: last });
        }
    }
    // セル数も認識用画像の上限（64文字行）に合わせ、実際の行数と面積は合成前に検査する。
    if (cols.length < 3 || (cols.length - 1) * (rows.length - 1) > 64) return null;
    const left = cols[0].lo, right = cols.at(-1).hi;
    const spans = (lines, start, end) => lines.every(line =>
        Math.abs(line.start - start) <= 3 && Math.abs(line.end - end) <= 3);
    if (!spans(rows, left, right) || !spans(cols, top, bottom)) return null;

    // 色付きの見出しだけ縦罫線の縁が1画素太くなり、縦棒として読まれた。
    // セルの上下を完全につなぐ場合だけ、その縁を文字領域から外す。
    function spansCell(x, y0, y1) {
        for (let y = y0; y < y1; y++) {
            if (!mask[y * width + x]) return false;
        }
        return true;
    }

    const boxes = [];
    let multiline = false;
    function add(x0, y0, x1, y1, cell) {
        const bands = gridTextBands(mask, width, x0, y0, x1, y1);
        // 罫線の外縁に残るアンチエイリアスは独立した文字行ではない。
        if (bands[0]?.y1 <= y0 + 2) bands.shift();
        if (bands.at(-1)?.y0 >= y1 - 2) bands.pop();
        if (!bands.length) return;
        if (cell && bands.length >= 2 && y1 - y0 >= 32) multiline = true;
        boxes.push({ cell, bands });
    }
    add(0, 0, width, top, false);
    for (let r = 1; r < rows.length; r++) {
        const y0 = rows[r - 1].hi, y1 = rows[r].lo;
        if (y1 - y0 < 12) return null;
        // 選択範囲の左右に別の本文があると、表だけに置き換えると欠落する。
        for (let y = y0; y < y1; y++) {
            if (mask.subarray(y * width, y * width + left).includes(1)
                || mask.subarray(y * width + right, (y + 1) * width).includes(1)) return null;
        }
        for (let c = 1; c < cols.length; c++) {
            const x0 = cols[c - 1].hi, x1 = cols[c].lo;
            if (x1 - x0 < 20) return null;
            const start = spansCell(x0, y0, y1) ? x0 + 1 : x0;
            const end = spansCell(x1 - 1, y0, y1) ? x1 - 1 : x1;
            add(start, y0, end, y1, true);
        }
    }
    add(0, bottom, width, height, false);
    return multiline && boxes.filter(box => box.cell).length >= 4 ? { boxes, background } : null;
}
