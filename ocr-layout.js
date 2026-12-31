// 普遍的OCRレイアウト解析と局所色差正規化バッチ認識モジュール。
//
// 従来の個別特化検出器（findClosedGrid / findHeaderGrid / findFlowDiagram /
// findOcrIllustrationLayout）が前提を外れて null を返すと、表・複数カラム・
// 色背景混在表・フローチャート・吹き出し・階層図・グラフ・アイコン凡例・
// 点線リーダー目次などが全て単一ブロック横書き（PSM.SINGLE_BLOCK）へ転落し、
// 列混線・暗背景文字消失・枠線や凡例四角のゴミ誤読・セル区切り消失が起きていた。
//
// 本モジュールは特定サイト・画像・語句に依存しない普遍的幾何・光学原理のみで
// 以下を統一処理する:
//   1. 点線リーダー付き目次・項目一覧（水平等間隔ドット列の除去と行単位セル化）
//   2. 汎用テーブル構造（罫線・薄線・滑らか背景色段差・垂直空白ガター、結合セル、空セル、単一行複数列）
//   3. 図解・グラフ・吹き出し・階層図・アイコン凡例（非テキスト塗りつぶし・アイコン・
//      文字内包閉枠/矢印の分離とテキストコンテナ抽出、空間順整列）
//   4. 複数カラム構造（完全貫通垂直ガター＋段落折り返し証拠による XY-Cut 分割）
//   5. カラーRGB原本からの局所背景色差・自動極性反転（白地黒文字化）バッチ認識
(() => {

const OCR_LAYOUT_MAX_AREA = 1_200_000;
const OCR_LAYOUT_BATCH_MAX_PIXELS = 2_200_000;
const OCR_LAYOUT_BATCH_MAX_DIM = 8192;
const OCR_LAYOUT_BATCH_GAP = 18;
const OCR_LAYOUT_TARGET_LINE_PX = 28;
const OCR_LAYOUT_MAX_STRIPS = 120;
const OCR_LAYOUT_MAX_LOCAL_RETRIES = 6;

// --- 1. 高速 1パス前計算と RGB 色差ユーティリティ ---

function rgbLum(r, g, b) {
    return (77 * r + 150 * g + 29 * b) >> 8;
}

function rgbDist(r1, g1, b1, r2, g2, b2) {
    const dr = r1 > r2 ? r1 - r2 : r2 - r1;
    const dg = g1 > g2 ? g1 - g2 : g2 - g1;
    const db = b1 > b2 ? b1 - b2 : b2 - b1;
    return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

function rgbSat(r, g, b) {
    const max = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const min = r < g ? (r < b ? r : b) : (g < b ? g : b);
    return max - min;
}

function buildImageStats(sourceCanvas) {
    const width = sourceCanvas.width;
    const height = sourceCanvas.height;
    const raw = readOcrCanvasPixels(sourceCanvas);
    const pixels = raw instanceof Uint8ClampedArray ? raw : new Uint8ClampedArray(raw);
    const n = width * height;
    const lum = new Uint8Array(n);
    const borderHist = new Int32Array(4096);
    const band = 2;
    let bestKey = 4095, bestCount = -1;

    for (let y = 0; y < height; y++) {
        const onY = y < band || y >= height - band;
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const p = rowOff + x;
            const i = p << 2;
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            lum[p] = (77 * r + 150 * g + 29 * b) >> 8;
            if ((onY || x < band || x >= width - band) && pixels[i + 3] >= 200) {
                const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
                const c = ++borderHist[key];
                if (c > bestCount) { bestCount = c; bestKey = key; }
            }
        }
    }
    const baseRgb = [
        Math.min(255, ((bestKey >> 8) & 15) * 16 + 8),
        Math.min(255, ((bestKey >> 4) & 15) * 16 + 8),
        Math.min(255, (bestKey & 15) * 16 + 8)
    ];
    return { pixels, lum, width, height, baseRgb };
}

function estimateBoxBgRgb(pixels, width, height, x0, y0, x1, y1) {
    const bx0 = Math.max(0, x0 | 0), by0 = Math.max(0, y0 | 0);
    const bx1 = Math.min(width, x1 | 0), by1 = Math.min(height, y1 | 0);
    if (bx1 <= bx0 || by1 <= by0) return [255, 255, 255];

    const hist = new Int32Array(4096);
    const stepX = bx1 - bx0 > 160 ? 2 : 1;
    const stepY = by1 - by0 > 160 ? 2 : 1;
    let bestKey = -1, bestW = -1;
    for (let y = by0; y < by1; y += stepY) {
        const onY = y < by0 + 2 || y >= by1 - 2;
        const rowOff = y * width;
        for (let x = bx0; x < bx1; x += stepX) {
            const i = (rowOff + x) << 2;
            if (pixels[i + 3] < 200) continue;
            const key = ((pixels[i] >> 4) << 8) | ((pixels[i + 1] >> 4) << 4) | (pixels[i + 2] >> 4);
            const w = (onY || x < bx0 + 2 || x >= bx1 - 2) ? 2 : 1;
            const nw = (hist[key] += w);
            if (nw > bestW) { bestW = nw; bestKey = key; }
        }
    }
    if (bestKey < 0) return [255, 255, 255];
    const br = ((bestKey >> 8) & 15) * 16 + 8;
    const bg = ((bestKey >> 4) & 15) * 16 + 8;
    const bb = (bestKey & 15) * 16 + 8;
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    for (let y = by0; y < by1; y += stepY) {
        const rowOff = y * width;
        for (let x = bx0; x < bx1; x += stepX) {
            const i = (rowOff + x) << 2;
            if (pixels[i + 3] < 200) continue;
            if (Math.abs(pixels[i] - br) <= 16 && Math.abs(pixels[i + 1] - bg) <= 16 && Math.abs(pixels[i + 2] - bb) <= 16) {
                sr += pixels[i]; sg += pixels[i + 1]; sb += pixels[i + 2]; cnt++;
            }
        }
    }
    return cnt > 0 ? [Math.round(sr / cnt), Math.round(sg / cnt), Math.round(sb / cnt)] : [br, bg, bb];
}

function buildLocalFgMask(pixels, width, height, x0, y0, x1, y1, bgRgb, threshold = 34) {
    const rw = Math.max(0, x1 - x0), rh = Math.max(0, y1 - y0);
    const mask = new Uint8Array(rw * rh);
    if (!rw || !rh) return { mask, rw, rh, count: 0 };
    const br = bgRgb[0], bg = bgRgb[1], bb = bgRgb[2];
    let count = 0;
    for (let ly = 0; ly < rh; ly++) {
        const rowOff = (y0 + ly) * width + x0;
        const mOff = ly * rw;
        for (let lx = 0; lx < rw; lx++) {
            const i = (rowOff + lx) << 2;
            if (pixels[i + 3] < 200) continue;
            if (rgbDist(pixels[i], pixels[i + 1], pixels[i + 2], br, bg, bb) >= threshold) {
                mask[mOff + lx] = 1;
                count++;
            }
        }
    }
    return { mask, rw, rh, count };
}

// 1行バンド内の水平等間隔点線リーダー（5個以上連続の均一微小ドット）を検出する。
function findDotLeaderSpans(mask, stride, lx0, ly0, lx1, ly1, originX) {
    const bh = ly1 - ly0, bw = lx1 - lx0;
    if (bw < 48 || bh < 6 || bh > 40) return [];
    const colActive = new Uint8Array(bw);
    const colMinY = new Int32Array(bw).fill(bh);
    const colMaxY = new Int32Array(bw).fill(-1);
    for (let dx = 0; dx < bw; dx++) {
        for (let dy = 0; dy < bh; dy++) {
            if (!mask[(ly0 + dy) * stride + (lx0 + dx)]) continue;
            colActive[dx] = 1;
            if (dy < colMinY[dx]) colMinY[dx] = dy;
            if (dy > colMaxY[dx]) colMaxY[dx] = dy;
        }
    }
    const dots = [];
    for (let dx = 0; dx < bw;) {
        if (!colActive[dx]) { dx++; continue; }
        const start = dx;
        let minY = bh, maxY = -1;
        while (dx < bw && colActive[dx]) {
            if (colMinY[dx] < minY) minY = colMinY[dx];
            if (colMaxY[dx] > maxY) maxY = colMaxY[dx];
            dx++;
        }
        const dw = dx - start, dh = maxY - minY + 1;
        // 真の点線ドットは小さく均一（幅<=4, 高さ<=4）
        if (dw <= 4 && dh <= 4) {
            dots.push({ x0: start, x1: dx, w: dw, h: dh, cy: (minY + maxY) / 2 });
        }
    }
    if (dots.length < 5) return [];

    const spans = [];
    let run = [dots[0]];
    const flush = () => {
        if (run.length < 5) return;
        const gaps = [];
        for (let i = 1; i < run.length; i++) gaps.push(run[i].x0 - run[i - 1].x1);
        gaps.sort((a, b) => a - b);
        const med = gaps[gaps.length >> 1];
        const regular = gaps.filter(g => Math.abs(g - med) <= Math.max(1, med * 0.4)).length;
        const runSpan = run.at(-1).x1 - run[0].x0;
        // 点線リーダーは少なくとも 36px 以上水平に続き、左側に項目名テキストが存在する
        if (med >= 1 && med <= 12 && runSpan >= 36 && run[0].x0 >= 12 && regular >= gaps.length * 0.8) {
            spans.push([originX + lx0 + run[0].x0 - 1, originX + lx0 + run.at(-1).x1 + 1]);
        }
    };
    for (let i = 1; i < dots.length; i++) {
        const prev = run.at(-1), cur = dots[i];
        const gap = cur.x0 - prev.x1;
        if (gap >= 1 && gap <= 12 && Math.abs(cur.cy - prev.cy) <= 2 && Math.abs(cur.w - prev.w) <= 1) {
            run.push(cur);
        } else {
            flush();
            run = [cur];
        }
    }
    flush();
    return spans;
}

// 矩形領域からテキスト行バンドを抽出する（全幅罫線残りやベタ塗りバーは自動除外）。
function extractBoxTextBands(pixels, width, height, x0, y0, x1, y1, opts = {}) {
    const ix = opts.insetX ?? 0, iy = opts.insetY ?? 0;
    const bx0 = Math.max(0, Math.min(width, (x0 + ix) | 0));
    const by0 = Math.max(0, Math.min(height, (y0 + iy) | 0));
    const bx1 = Math.max(bx0, Math.min(width, (x1 - ix) | 0));
    const by1 = Math.max(by0, Math.min(height, (y1 - iy) | 0));
    const rw = bx1 - bx0, rh = by1 - by0;
    if (rw < 4 || rh < 6) return [];

    const bgRgb = opts.bgRgb || estimateBoxBgRgb(pixels, width, height, bx0, by0, bx1, by1);
    const { mask } = buildLocalFgMask(pixels, width, height, bx0, by0, bx1, by1, bgRgb, opts.threshold ?? 34);

    for (const lx of [0, 1, rw - 2, rw - 1]) {
        if (lx < 0 || lx >= rw) continue;
        let vCnt = 0;
        for (let ly = 0; ly < rh; ly++) if (mask[ly * rw + lx]) vCnt++;
        if (vCnt >= rh * 0.82 && rh >= 12) {
            for (let ly = 0; ly < rh; ly++) mask[ly * rw + lx] = 0;
        }
    }

    const rowCounts = new Int32Array(rh);
    const rowMinX = new Int32Array(rh).fill(rw);
    const rowMaxX = new Int32Array(rh).fill(-1);
    for (let ly = 0; ly < rh; ly++) {
        let cnt = 0, lx0 = rw, lx1 = -1;
        const off = ly * rw;
        for (let lx = 0; lx < rw; lx++) {
            if (!mask[off + lx]) continue;
            cnt++;
            if (lx < lx0) lx0 = lx;
            if (lx > lx1) lx1 = lx;
        }
        if (cnt >= rw * 0.88 && rw >= 24) continue;
        rowCounts[ly] = cnt;
        rowMinX[ly] = lx0;
        rowMaxX[ly] = lx1;
    }

    const bands = [];
    for (let ly = 0; ly < rh; ly++) {
        if (rowCounts[ly] < 1) continue;
        const last = bands.at(-1);
        if (last && ly <= last.ly1 + 1) {
            last.ly1 = ly + 1;
            if (rowMinX[ly] < last.lx0) last.lx0 = rowMinX[ly];
            if (rowMaxX[ly] + 1 > last.lx1) last.lx1 = rowMaxX[ly] + 1;
            last.inkCount += rowCounts[ly];
        } else {
            bands.push({ lx0: rowMinX[ly], lx1: rowMaxX[ly] + 1, ly0: ly, ly1: ly + 1, inkCount: rowCounts[ly] });
        }
    }

    const result = [];
    for (const b of bands) {
        const bw = b.lx1 - b.lx0, bh = b.ly1 - b.ly0;
        // 1桁数字 ("1") や1文字セル ("肺") を落とさないよう最小幅 2px・最小画素数 6 を許容
        if (bh < 6 || bw < 2 || b.inkCount < 6) continue;
        if (b.inkCount > bw * bh * 0.88 && (bh <= 5 || bw >= bh * 6)) continue;
        const gx0 = bx0 + b.lx0, gy0 = by0 + b.ly0, gx1 = bx0 + b.lx1, gy1 = by0 + b.ly1;
        const eraseSpans = findDotLeaderSpans(mask, rw, b.lx0, b.ly0, b.lx1, b.ly1, bx0);
        const bandBg = opts.perBandBg
            ? estimateBoxBgRgb(pixels, width, height, Math.max(bx0, gx0 - 3), Math.max(by0, gy0 - 2),
                Math.min(bx1, gx1 + 3), Math.min(by1, gy1 + 2))
            : bgRgb;
        result.push({
            x0: gx0, y0: gy0, x1: gx1, y1: gy1, bgRgb: bandBg,
            ...(eraseSpans.length ? { eraseSpans } : {})
        });
    }
    return result;
}

// --- 2. セパレータ検出（細い罫線 + 水平/垂直に滑らかな純背景色段差） ---

function mergePositions(positions, maxGap = 3) {
    if (!positions.length) return [];
    const out = [{ lo: positions[0], hi: positions[0] + 1 }];
    for (let i = 1; i < positions.length; i++) {
        const p = positions[i], last = out.at(-1);
        if (p <= last.hi + maxGap) last.hi = p + 1;
        else out.push({ lo: p, hi: p + 1 });
    }
    return out;
}

// 水平罫線および「上下とも水平方向に滑らかな一様背景同士の色段差」のみを検出する。
// 文字行の縁は水平方向に輝度が激変するため滑らか条件で完全に除外され、ダークモード本文誤爆を防ぐ。
function findHorizontalSeparators(stats, x0, x1) {
    const { pixels, lum, width, height } = stats;
    const span = x1 - x0;
    if (span < 40 || height < 28) return [];
    const hitY = [];
    for (let y = 2; y < height - 2; y++) {
        let ruleHits = 0, stepHits = 0;
        const rowC = y * width, rowU1 = (y - 1) * width;
        const rowU = Math.max(0, y - 2) * width, rowD = Math.min(height - 1, y + 2) * width;
        const rowU3 = Math.max(0, y - 3) * width, rowD3 = Math.min(height - 1, y + 3) * width;
        for (let x = x0; x < x1 - 1; x++) {
            const pC = rowC + x, pU1 = rowU1 + x;
            const lc = lum[pC];
            const lu = lum[rowU + x], ld = lum[rowD + x];
            const lu3 = lum[rowU3 + x], ld3 = lum[rowD3 + x];
            const thr = (lu >= 232 && ld >= 232) ? 5 : 6;
            if ((lc + thr < lu && lc + thr < ld) || (lc - thr > lu && lc - thr > ld)
                || (lc + 6 < lu3 && lc + 6 < ld3) || (lc - 6 > lu3 && lc - 6 > ld3)) {
                ruleHits++;
            }
            // 水平に滑らかな背景画素同士の段差だけを加算
            if (Math.abs(lc - lum[pC + 1]) <= 12 && Math.abs(lum[pU1] - lum[pU1 + 1]) <= 12) {
                const ic = pC << 2, iu = pU1 << 2;
                if (rgbDist(pixels[ic], pixels[ic + 1], pixels[ic + 2],
                    pixels[iu], pixels[iu + 1], pixels[iu + 2]) >= 22) stepHits++;
            }
        }
        if (ruleHits >= span * 0.44 || stepHits >= span * 0.44) hitY.push(y);
    }
    return mergePositions(hitY, 3);
}

function findVerticalSeparators(stats, y0, y1, minRatio = 0.35) {
    const { pixels, lum, width } = stats;
    const span = y1 - y0;
    if (span < 28 || width < 60) return [];
    const hitX = [];
    for (let x = 2; x < width - 2; x++) {
        let ruleHits = 0, stepHits = 0;
        const xL = Math.max(0, x - 3), xR = Math.min(width - 1, x + 3);
        for (let y = y0; y < y1 - 1; y++) {
            const base = y * width, baseN = (y + 1) * width;
            const lc = lum[base + x], ll = lum[base + xL], lr = lum[base + xR];
            if ((lc + 6 < ll && lc + 6 < lr) || (lc - 6 > ll && lc - 6 > lr)) ruleHits++;
            // 垂直に滑らかな背景画素同士の色段差だけを加算
            if (Math.abs(lc - lum[baseN + x]) <= 12 && Math.abs(lum[base + x - 1] - lum[baseN + x - 1]) <= 12) {
                const ic = (base + x) << 2, il = (base + x - 1) << 2;
                if (rgbDist(pixels[ic], pixels[ic + 1], pixels[ic + 2],
                    pixels[il], pixels[il + 1], pixels[il + 2]) >= 22) stepHits++;
            }
        }
        if (ruleHits >= span * minRatio || stepHits >= span * minRatio) hitX.push(x);
    }
    return mergePositions(hitX, 3);
}

function hasVerticalWall(stats, xLo, xHi, y0, y1) {
    const { pixels, lum, width } = stats;
    const sy0 = Math.max(0, y0 + 3), sy1 = y1 - 3;
    if (sy1 - sy0 < 8) return false;
    const a = Math.max(1, xLo | 0), b = Math.min(width - 2, Math.max(a, (xHi | 0) - 1));
    const xL = Math.max(0, a - 3), xR = Math.min(width - 1, b + 3);
    let hits = 0;
    for (let y = sy0; y < sy1; y++) {
        const base = y * width;
        const ll = lum[base + xL], lr = lum[base + xR];
        let isRule = false;
        for (let x = a; x <= b; x++) {
            const lc = lum[base + x];
            if ((lc + 5 < ll && lc + 5 < lr) || (lc - 5 > ll && lc - 5 > lr)) { isRule = true; break; }
        }
        const il = (base + xL) << 2, ir = (base + xR) << 2;
        const isStep = rgbDist(pixels[il], pixels[il + 1], pixels[il + 2],
            pixels[ir], pixels[ir + 1], pixels[ir + 2]) >= 20;
        if (isRule || isStep) hits++;
    }
    return hits >= (sy1 - sy0) * 0.50;
}

function hasHorizontalWall(stats, yLo, yHi, x0, x1) {
    const { pixels, lum, width, height } = stats;
    const sx0 = Math.max(0, x0 + 3), sx1 = x1 - 3;
    if (sx1 - sx0 < 10) return false;
    const a = Math.max(1, yLo | 0), b = Math.min(height - 2, Math.max(a, (yHi | 0) - 1));
    const yU = Math.max(0, a - 3), yD = Math.min(height - 1, b + 3);
    let hits = 0;
    for (let x = sx0; x < sx1; x++) {
        const lu = lum[yU * width + x], ld = lum[yD * width + x];
        let isRule = false;
        for (let y = a; y <= b; y++) {
            const lc = lum[y * width + x];
            if ((lc + 5 < lu && lc + 5 < ld) || (lc - 5 > lu && lc - 5 > ld)) { isRule = true; break; }
        }
        const iu = (yU * width + x) << 2, id = (yD * width + x) << 2;
        const isStep = rgbDist(pixels[iu], pixels[iu + 1], pixels[iu + 2],
            pixels[id], pixels[id + 1], pixels[id + 2]) >= 20;
        if (isRule || isStep) hits++;
    }
    return hits >= (sx1 - sx0) * 0.50;
}

// --- 3. プリミティブ1: 汎用テーブル構造検出 ---

function detectUniversalTable(stats, isVerticalText) {
    const { pixels, width, height, baseRgb } = stats;
    if (isVerticalText || width < 120 || height < 52) return null;

    const allHSeps = findHorizontalSeparators(stats, 0, width);
    // 選択境界ギリギリ（上下 14px 以内）に映り込んだ隣行の縁は行分割線から除外
    const hSeps = allHSeps.filter(s => s.lo >= 14 && s.hi <= height - 14);
    const vSepsFull = findVerticalSeparators(stats, 0, height, 0.35);

    // ケースA: 単一行×複数列の表選択（例: 色背景1行3列表 V225）。
    // 内部の水平区切りが0本のときだけ適用し、複数色帯や複数段落カラム (V245) は下段へ回す。
    if (hSeps.length === 0) {
        const strongV = findVerticalSeparators(stats, 0, height, 0.65);
        const innerV = strongV.filter(s => s.lo >= 24 && s.hi <= width - 24);
        if (innerV.length >= 1 && innerV.length <= 10) {
            // 上下端に隣行の縁があればトリムした垂直範囲を使用
            const rowTop = allHSeps.find(s => s.hi < 14)?.hi ?? 0;
            const rowBot = allHSeps.find(s => s.lo > height - 14)?.lo ?? height;
            const xEdges = [{ lo: 0, hi: 0 }, ...innerV, { lo: width, hi: width }];
            const rowBoxes = [];
            let hasMultiline = false;
            let hasTallMergedBlob = false;
            for (let c = 0; c < xEdges.length - 1; c++) {
                const cx0 = xEdges[c].hi, cx1 = xEdges[c + 1].lo;
                if (cx1 - cx0 < 20) continue;
                const bands = extractBoxTextBands(pixels, width, height, cx0, rowTop, cx1, rowBot, { insetX: 3, insetY: 2 });
                if (bands.some(b => b.y1 - b.y0 > 46)) hasTallMergedBlob = true;
                if (bands.length >= 2) hasMultiline = true;
                if (bands.length) rowBoxes.push({ bands, x0: cx0, y0: rowTop, x1: cx1, y1: rowBot });
            }
            if (!hasTallMergedBlob && rowBoxes.length >= 2 && hasMultiline && rowBoxes.every(b => b.bands.length <= 18)) {
                return { kind: "table-single-row", boxes: rowBoxes };
            }
        }
    }

    // 水平行区間の構築
    let yEdges = [];
    if (hSeps.length >= 1 && hSeps.length <= 35) {
        if (hSeps[0].lo >= 16) yEdges.push({ lo: 0, hi: 0, synthetic: true });
        for (const s of hSeps) yEdges.push(s);
        if (height - hSeps.at(-1).hi >= 16) yEdges.push({ lo: height, hi: height, synthetic: true });
    }
    // 水平罫線が薄く検出できなかった場合（外枠欠け・極薄罫線表）、水平空白バンドで行分割を試す
    if (yEdges.length < 3 && vSepsFull.length >= 1) {
        const { mask } = buildLocalFgMask(pixels, width, height, 0, 0, width, height, baseRgb, 32);
        const rowHit = new Uint8Array(height);
        for (let y = 0; y < height; y++) {
            const off = y * width;
            let cnt = 0;
            for (let x = 0; x < width; x++) if (mask[off + x]) cnt++;
            if (cnt >= 3 && cnt < width * 0.88) rowHit[y] = 1;
        }
        const blankSplits = [];
        for (let y = 8; y < height - 8;) {
            if (rowHit[y]) { y++; continue; }
            const s = y;
            while (y < height - 8 && !rowHit[y]) y++;
            if (y - s >= 5) blankSplits.push({ lo: (s + y) >> 1, hi: ((s + y) >> 1) + 1, synthetic: true });
        }
        if (blankSplits.length >= 2 && blankSplits.length <= 25) {
            yEdges = [{ lo: 0, hi: 0, synthetic: true }, ...blankSplits, { lo: height, hi: height, synthetic: true }];
        }
    }
    if (yEdges.length < 3) return null;

    const rowRanges = [];
    for (let r = 0; r < yEdges.length - 1; r++) {
        const ry0 = yEdges[r].hi, ry1 = yEdges[r + 1].lo;
        if (ry1 - ry0 >= 14) rowRanges.push({ y0: ry0, y1: ry1, edgeAbove: yEdges[r], edgeBelow: yEdges[r + 1] });
    }
    if (rowRanges.length < 2) return null;
    const tableTop = rowRanges[0].y0, tableBottom = rowRanges.at(-1).y1;
    const vSeps = findVerticalSeparators(stats, tableTop, tableBottom, 0.32);
    const hasInnerWallPre = vSeps.some(s => s.lo >= 20 && s.hi <= width - 20);
    // 1行目だけで画像高さの65%超を占めて下端に細い行しか無い場合（2カラムPDFの下端枠等）や、
    // 内部縦壁が無いのに1行が72%超を占める極端な偏りはテーブルではなく複数カラムへ譲る。
    // （見出し行が薄く2行目データ行が厚い色表 V224 は 1行目 16% なので正常に表として残る）
    const firstRowH = rowRanges[0].y1 - rowRanges[0].y0;
    if (rowRanges.length <= 3 && (firstRowH > height * 0.65
        || (!hasInnerWallPre && Math.max(...rowRanges.map(r => r.y1 - r.y0)) > height * 0.72))) {
        return null;
    }

    // 各行のテキスト占有 X を集計し、罫線が少ない表だけ全データ行の 80% 以上を貫通する垂直空白ガターで補完する
    const colOccupied = new Int32Array(width);
    let nonEmptyRows = 0;
    for (const rr of rowRanges) {
        const rowBg = estimateBoxBgRgb(pixels, width, height, 0, rr.y0 + 1, width, rr.y1 - 1);
        const { mask } = buildLocalFgMask(pixels, width, height, 0, rr.y0 + 2, width, rr.y1 - 2, rowBg, 34);
        const rh = Math.max(0, rr.y1 - rr.y0 - 4);
        if (rh <= 0) continue;
        let hasInk = false;
        const colHit = new Uint8Array(width);
        for (let ly = 0; ly < rh; ly++) {
            const off = ly * width;
            for (let x = 0; x < width; x++) if (mask[off + x]) { colHit[x] = 1; hasInk = true; }
        }
        if (hasInk) {
            nonEmptyRows++;
            for (let x = 0; x < width; x++) colOccupied[x] += colHit[x];
        }
    }
    if (nonEmptyRows < 2) return null;

    const xEdges = [];
    const addXEdge = (lo, hi, kind) => {
        const ex = xEdges.find(e => !(hi + 6 < e.lo || lo - 6 > e.hi));
        if (ex) {
            if (kind === "wall" && ex.kind !== "wall") { ex.lo = lo; ex.hi = hi; ex.kind = "wall"; }
            return;
        }
        xEdges.push({ lo, hi, kind });
    };
    for (const s of vSeps) addXEdge(s.lo, s.hi, "wall");

    // すでに内部縦罫線/色境界が 2 本以上見つかった明確な罫線表では、列内の余白に偽ガターを混ぜない
    const innerWallsCount = vSeps.filter(s => s.lo >= 16 && s.hi <= width - 16).length;
    if (innerWallsCount < 2) {
        const maxAllowedOcc = Math.floor(nonEmptyRows * 0.2);
        for (let x = 14; x < width - 14;) {
            if (colOccupied[x] > maxAllowedOcc) { x++; continue; }
            const start = x;
            while (x < width - 14 && colOccupied[x] <= maxAllowedOcc) x++;
            if (x - start >= 12) {
                const mid = (start + x) >> 1;
                addXEdge(mid, mid + 1, "gutter");
            }
        }
    }
    xEdges.sort((a, b) => a.lo - b.lo);
    if (!xEdges.length || xEdges[0].lo >= 16) xEdges.unshift({ lo: 0, hi: 0, kind: "edge" });
    if (width - xEdges.at(-1).hi >= 16) xEdges.push({ lo: width, hi: width, kind: "edge" });
    if (xEdges.length < 3 || xEdges.length > 16) return null;

    const cols = [];
    for (let c = 0; c < xEdges.length - 1; c++) {
        if (xEdges[c + 1].lo - xEdges[c].hi >= 18) {
            cols.push({ x0: xEdges[c].hi, x1: xEdges[c + 1].lo, leftEdge: xEdges[c], rightEdge: xEdges[c + 1] });
        }
    }
    if (cols.length < 2) return null;

    const R = rowRanges.length, C = cols.length;
    if (R * C > 120) return null;
    const visited = new Uint8Array(R * C);
    const boxes = [];
    let multiCellRows = 0;

    for (let r = 0; r < R; r++) {
        let cellsInRow = 0;
        for (let c = 0; c < C; c++) {
            if (visited[r * C + c]) continue;
            let cEnd = c;
            while (cEnd + 1 < C && !visited[r * C + cEnd + 1]) {
                const sep = cols[cEnd].rightEdge;
                const sepX = (sep.lo + sep.hi) >> 1;
                if (sep.kind === "wall" && hasVerticalWall(stats, sep.lo, sep.hi, rowRanges[r].y0, rowRanges[r].y1)) break;
                if (sep.kind === "gutter") {
                    const rBg = estimateBoxBgRgb(pixels, width, height, cols[cEnd].x0, rowRanges[r].y0, cols[cEnd + 1].x1, rowRanges[r].y1);
                    const { count } = buildLocalFgMask(pixels, width, height,
                        Math.max(0, sepX - 4), rowRanges[r].y0 + 2, Math.min(width, sepX + 5), rowRanges[r].y1 - 2, rBg, 34);
                    if (count <= 2) break;
                }
                cEnd++;
            }
            let rEnd = r;
            while (rEnd + 1 < R) {
                const eb = rowRanges[rEnd].edgeBelow;
                if (eb.synthetic) break;
                if (hasHorizontalWall(stats, eb.lo, eb.hi, cols[c].x0, cols[cEnd].x1)) break;
                let conflict = false;
                for (let cc = c; cc <= cEnd; cc++) if (visited[(rEnd + 1) * C + cc]) conflict = true;
                if (conflict) break;
                rEnd++;
            }
            for (let rr = r; rr <= rEnd; rr++) for (let cc = c; cc <= cEnd; cc++) visited[rr * C + cc] = 1;

            const cx0 = cols[c].x0, cy0 = rowRanges[r].y0, cx1 = cols[cEnd].x1, cy1 = rowRanges[rEnd].y1;
            const bands = extractBoxTextBands(pixels, width, height, cx0, cy0, cx1, cy1, { insetX: 2, insetY: 2 });
            if (!bands.length) continue;
            boxes.push({ bands, x0: cx0, y0: cy0, x1: cx1, y1: cy1, row: r, col: c });
            cellsInRow++;
        }
        if (cellsInRow >= 2) multiCellRows++;
    }

    const activeRows = new Set(boxes.map(b => b.row)).size;
    if (multiCellRows < 2 || multiCellRows < activeRows * 0.55 || boxes.length < 4) return null;
    const hasInnerWall = vSeps.some(s => s.lo >= 20 && s.hi <= width - 20);
    // 2行だけかつ内部縦壁も無い場合（見出し＋2カラム本文など）はマルチカラムへ譲る
    if (activeRows <= 2 && !hasInnerWall) return null;
    // 罫線も縦壁も無い純空白表は最低 3行×2列（6セル以上）を要求
    if (hSeps.length < 2 && !hasInnerWall && (multiCellRows < 3 || boxes.length < 6)) return null;

    const totalBands = boxes.reduce((s, b) => s + b.bands.length, 0);
    if (totalBands < 4 || totalBands > OCR_LAYOUT_MAX_STRIPS) return null;
    return { kind: "table", boxes };
}

// --- 4. プリミティブ2: 汎用図解・フローチャート・吹き出し・階層図・グラフ・アイコン凡例 ---

function labelMaskComponents(mask, width, height, maxComponents = 2200) {
    const ids = new Int32Array(mask.length);
    const queue = new Int32Array(mask.length);
    const comps = [];
    for (let p = 0; p < mask.length; p++) {
        if (!mask[p] || ids[p]) continue;
        if (comps.length >= maxComponents) break;
        const id = comps.length + 1;
        let qHead = 0, qTail = 1;
        queue[0] = p;
        ids[p] = id;
        let x0 = width, x1 = 0, y0 = height, y1 = 0;
        while (qHead < qTail) {
            const cur = queue[qHead++];
            const cx = cur % width, cy = (cur / width) | 0;
            if (cx < x0) x0 = cx;
            if (cx + 1 > x1) x1 = cx + 1;
            if (cy < y0) y0 = cy;
            if (cy + 1 > y1) y1 = cy + 1;
            const ny0 = cy > 0 ? cy - 1 : 0, ny1 = cy + 1 < height ? cy + 1 : height - 1;
            const nx0 = cx > 0 ? cx - 1 : 0, nx1 = cx + 1 < width ? cx + 1 : width - 1;
            for (let ny = ny0; ny <= ny1; ny++) {
                const off = ny * width;
                for (let nx = nx0; nx <= nx1; nx++) {
                    const np = off + nx;
                    if (!mask[np] || ids[np]) continue;
                    ids[np] = id;
                    queue[qTail++] = np;
                }
            }
        }
        comps.push({ id, x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, count: qTail });
    }
    return { comps, ids };
}

function findUniformColorRegions(stats) {
    const { pixels, width, height, baseRgb } = stats;
    const br = baseRgb[0], bg = baseRgb[1], bb = baseRgb[2];
    const n = width * height;
    const nonBg = new Uint8Array(n);
    let nonBgCount = 0;
    for (let p = 0; p < n; p++) {
        const i = p << 2;
        if (pixels[i + 3] < 200) continue;
        if (rgbDist(pixels[i], pixels[i + 1], pixels[i + 2], br, bg, bb) >= 28) {
            nonBg[p] = 1;
            nonBgCount++;
        }
    }
    const ids = new Int32Array(n);
    const queue = new Int32Array(n);
    const regions = [];
    if (nonBgCount < 64) return { regions, ids, nonBg };

    for (let p = 0; p < n; p++) {
        if (!nonBg[p] || ids[p]) continue;
        const si = p << 2;
        const sr = pixels[si], sg = pixels[si + 1], sb = pixels[si + 2];
        const id = regions.length + 1;
        let qHead = 0, qTail = 1;
        queue[0] = p;
        ids[p] = id;
        let x0 = width, x1 = 0, y0 = height, y1 = 0;
        let sumR = 0, sumG = 0, sumB = 0;
        while (qHead < qTail) {
            const cur = queue[qHead++];
            const cx = cur % width, cy = (cur / width) | 0;
            const ci = cur << 2;
            sumR += pixels[ci]; sumG += pixels[ci + 1]; sumB += pixels[ci + 2];
            if (cx < x0) x0 = cx;
            if (cx + 1 > x1) x1 = cx + 1;
            if (cy < y0) y0 = cy;
            if (cy + 1 > y1) y1 = cy + 1;
            if (cx > 0) {
                const np = cur - 1;
                if (nonBg[np] && !ids[np] && rgbDist(pixels[np << 2], pixels[(np << 2) + 1], pixels[(np << 2) + 2], sr, sg, sb) <= 34) {
                    ids[np] = id; queue[qTail++] = np;
                }
            }
            if (cx + 1 < width) {
                const np = cur + 1;
                if (nonBg[np] && !ids[np] && rgbDist(pixels[np << 2], pixels[(np << 2) + 1], pixels[(np << 2) + 2], sr, sg, sb) <= 34) {
                    ids[np] = id; queue[qTail++] = np;
                }
            }
            if (cy > 0) {
                const np = cur - width;
                if (nonBg[np] && !ids[np] && rgbDist(pixels[np << 2], pixels[(np << 2) + 1], pixels[(np << 2) + 2], sr, sg, sb) <= 34) {
                    ids[np] = id; queue[qTail++] = np;
                }
            }
            if (cy + 1 < height) {
                const np = cur + width;
                if (nonBg[np] && !ids[np] && rgbDist(pixels[np << 2], pixels[(np << 2) + 1], pixels[(np << 2) + 2], sr, sg, sb) <= 34) {
                    ids[np] = id; queue[qTail++] = np;
                }
            }
        }
        const w = x1 - x0, h = y1 - y0;
        if (qTail < 64 || w < 8 || h < 8) continue;
        const avgRgb = [Math.round(sumR / qTail), Math.round(sumG / qTail), Math.round(sumB / qTail)];
        regions.push({
            id, x0, y0, x1, y1, w, h, count: qTail,
            fillRatio: qTail / (w * h),
            rgb: avgRgb,
            sat: rgbSat(avgRgb[0], avgRgb[1], avgRgb[2])
        });
    }
    return { regions, ids, nonBg };
}

function findNestedWhiteBoxes(pixels, width, height, outerBox) {
    const rw = outerBox.w, rh = outerBox.h;
    if (rw < 110 || rh < 22) return [];
    const whiteMask = new Uint8Array(rw * rh);
    for (let ly = 0; ly < rh; ly++) {
        const rowOff = (outerBox.y0 + ly) * width + outerBox.x0;
        for (let lx = 0; lx < rw; lx++) {
            const i = (rowOff + lx) << 2;
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            if (rgbLum(r, g, b) >= 230 && rgbSat(r, g, b) <= 24) whiteMask[ly * rw + lx] = 1;
        }
    }
    const { comps } = labelMaskComponents(whiteMask, rw, rh, 160);
    const nested = [];
    for (const c of comps) {
        // 白文字1文字（20〜35px四方の白グリフ）を「入れ子白ボックス」と誤認しないよう、
        // 矩形カード相当の白充填率と上下辺の白連続性を要求する（小サイズカード自体は許容）。
        if (c.w < 24 || c.h < 13 || c.count < 220) continue;
        if (c.count / (c.w * c.h) < 0.50) continue;
        let topWhite = 0, botWhite = 0, leftWhite = 0, rightWhite = 0;
        const ty = c.y0, by = c.y1 - 1, lx0 = c.x0, rx1 = c.x1 - 1;
        for (let lx = c.x0; lx < c.x1; lx++) {
            if (whiteMask[ty * rw + lx] || (ty + 1 < rh && whiteMask[(ty + 1) * rw + lx])) topWhite++;
            if (whiteMask[by * rw + lx] || (by > 0 && whiteMask[(by - 1) * rw + lx])) botWhite++;
        }
        for (let ly = c.y0; ly < c.y1; ly++) {
            if (whiteMask[ly * rw + lx0] || (lx0 + 1 < rw && whiteMask[ly * rw + lx0 + 1])) leftWhite++;
            if (whiteMask[ly * rw + rx1] || (rx1 > 0 && whiteMask[ly * rw + rx1 - 1])) rightWhite++;
        }
        if (topWhite < c.w * 0.65 || botWhite < c.w * 0.65
            || leftWhite < c.h * 0.60 || rightWhite < c.h * 0.60) continue;
        const gx0 = outerBox.x0 + c.x0, gy0 = outerBox.y0 + c.y0;
        const gx1 = outerBox.x0 + c.x1, gy1 = outerBox.y0 + c.y1;
        const bands = extractBoxTextBands(pixels, width, height, gx0, gy0, gx1, gy1, {
            insetX: 2, insetY: 1, bgRgb: [255, 255, 255], threshold: 36
        });
        if (!bands.length) continue;
        nested.push({ x0: gx0, y0: gy0, x1: gx1, y1: gy1, bands, bgRgb: [255, 255, 255] });
    }
    return nested.length >= 2 ? nested : [];
}

function boxOverlapRatio(a, b) {
    const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
    if (ox <= 0 || oy <= 0) return 0;
    const minArea = Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0));
    return minArea > 0 ? (ox * oy) / minArea : 0;
}

function sortNodesReadingOrder(nodes, width) {
    if (nodes.length <= 1) return nodes;
    // Y帯（水平に並んだ行、例: グラフのX軸ラベル January..July 等）を先に把握する。
    // 4個以上のノードが同じ水平帯に並ぶ行を途中で分断する X 位置では左右パネル分割を行わない。
    const preTiers = [];
    for (const n of nodes.slice().sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)) {
        let placed = false;
        for (const t of preTiers) {
            const ov = Math.min(t.y1, n.y1) - Math.max(t.y0, n.y0);
            const mh = Math.min(t.y1 - t.y0, n.y1 - n.y0);
            if (ov >= Math.max(4, mh * 0.4)) {
                t.items.push(n); t.y0 = Math.min(t.y0, n.y0); t.y1 = Math.max(t.y1, n.y1);
                t.x0 = Math.min(t.x0, n.x0); t.x1 = Math.max(t.x1, n.x1);
                placed = true; break;
            }
        }
        if (!placed) preTiers.push({ y0: n.y0, y1: n.y1, x0: n.x0, x1: n.x1, items: [n] });
    }
    // 短ラベルが4個以上横並びする行（グラフのX軸ラベル等）を途中で分断する X 位置ではパネル分割しない
    const wideRowTiers = preTiers.filter(t => t.items.length >= 4
        && t.items.every(n => n.bands.length === 1 && (n.x1 - n.x0) <= width * 0.2));

    const xs = nodes.map(n => [n.x0, n.x1]).sort((a, b) => a[0] - b[0]);
    let splitX = -1, maxRight = xs[0][1], bestGap = 0;
    for (let i = 1; i < xs.length; i++) {
        const gap = xs[i][0] - maxRight;
        if (gap >= 14 && gap > bestGap) {
            const candX = (maxRight + xs[i][0]) / 2;
            const cutsWideRow = wideRowTiers.some(t => candX > t.x0 && candX < t.x1);
            if (!cutsWideRow) {
                const leftNodes = nodes.filter(n => n.x1 <= maxRight + 2);
                const rightNodes = nodes.filter(n => n.x0 >= xs[i][0] - 2);
                const spanY = (arr) => arr.length
                    ? Math.max(...arr.map(n => n.y1)) - Math.min(...arr.map(n => n.y0)) : 0;
                const minY = (arr) => Math.min(...arr.map(n => n.y0));
                const totalBands = (arr) => arr.reduce((s, n) => s + n.bands.length, 0);
                // 右側の最上端が左側の最上端より大きく上にある場合（例: グラフのタイトルが右上・Y軸が左）は
                // 先に上段のタイトルを読むべきなので左右パネル分割しない。
                const rightStartsMuchHigher = leftNodes.length && rightNodes.length
                    && minY(rightNodes) < minY(leftNodes) - 24;
                if (!rightStartsMuchHigher && leftNodes.length >= 1 && rightNodes.length >= 1
                    && (totalBands(leftNodes) >= 3 || leftNodes.length >= 2)
                    && (totalBands(rightNodes) >= 3 || rightNodes.length >= 2)
                    && spanY(leftNodes) >= 55 && spanY(rightNodes) >= 55
                    && Math.min(Math.max(...leftNodes.map(n => n.y1)), Math.max(...rightNodes.map(n => n.y1)))
                       - Math.max(minY(leftNodes), minY(rightNodes)) >= 40) {
                    bestGap = gap;
                    splitX = candX;
                }
            }
        }
        if (xs[i][1] > maxRight) maxRight = xs[i][1];
    }
    if (splitX > 0 && bestGap >= 16 && width >= 200) {
        const left = nodes.filter(n => (n.x0 + n.x1) / 2 < splitX);
        const right = nodes.filter(n => (n.x0 + n.x1) / 2 >= splitX);
        if (left.length && right.length) {
            return [...sortNodesReadingOrder(left, splitX), ...sortNodesReadingOrder(right, width - splitX)];
        }
    }

    const sorted = nodes.slice().sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const tiers = [];
    for (const n of sorted) {
        let placed = false;
        for (const tier of tiers) {
            const overlap = Math.min(tier.y1, n.y1) - Math.max(tier.y0, n.y0);
            const minH = Math.min(tier.y1 - tier.y0, n.y1 - n.y0);
            if (overlap >= Math.max(4, minH * 0.4)) {
                tier.items.push(n);
                tier.y0 = Math.min(tier.y0, n.y0);
                tier.y1 = Math.max(tier.y1, n.y1);
                placed = true;
                break;
            }
        }
        if (!placed) tiers.push({ y0: n.y0, y1: n.y1, items: [n] });
    }
    tiers.sort((a, b) => a.y0 - b.y0);
    const out = [];
    for (const tier of tiers) {
        tier.items.sort((a, b) => a.x0 - b.x0 || a.y0 - b.y0);
        out.push(...tier.items);
    }
    return out;
}

// 角丸・円・吹き出し等の色領域 reg の「真の内部（外周の白背景や枠線を除いた穴埋め領域）」だけから
// テキスト行バンドを抽出する。外接矩形四隅のページ背景色を誤って文字インク扱いするのを防ぐ。
function extractColorRegionTextBands(pixels, width, height, reg, regionIds) {
    const rw = reg.w, rh = reg.h;
    if (rw < 16 || rh < 12) return [];
    const leftX = new Int32Array(rh).fill(rw);
    const rightX = new Int32Array(rh).fill(-1);
    const topY = new Int32Array(rw).fill(rh);
    const botY = new Int32Array(rw).fill(-1);
    for (let ly = 0; ly < rh; ly++) {
        const rowOff = (reg.y0 + ly) * width + reg.x0;
        for (let lx = 0; lx < rw; lx++) {
            if (regionIds[rowOff + lx] !== reg.id) continue;
            if (lx < leftX[ly]) leftX[ly] = lx;
            if (lx > rightX[ly]) rightX[ly] = lx;
            if (ly < topY[lx]) topY[lx] = ly;
            if (ly > botY[lx]) botY[lx] = ly;
        }
    }
    const br = reg.rgb[0], bg = reg.rgb[1], bb = reg.rgb[2];
    const rowCounts = new Int32Array(rh);
    const rowMinX = new Int32Array(rh).fill(rw);
    const rowMaxX = new Int32Array(rh).fill(-1);
    let innerTotal = 0, innerDiff = 0;
    for (let ly = 2; ly < rh - 2; ly++) {
        const lxStart = leftX[ly] + 2, lxEnd = rightX[ly] - 2;
        if (lxEnd <= lxStart) continue;
        const rowOff = (reg.y0 + ly) * width + reg.x0;
        let cnt = 0, rMin = rw, rMax = -1;
        for (let lx = lxStart; lx <= lxEnd; lx++) {
            if (ly < topY[lx] + 2 || ly > botY[lx] - 2) continue;
            innerTotal++;
            const i = (rowOff + lx) << 2;
            if (rgbDist(pixels[i], pixels[i + 1], pixels[i + 2], br, bg, bb) >= 36) {
                cnt++;
                innerDiff++;
                if (lx < rMin) rMin = lx;
                if (lx > rMax) rMax = lx;
            }
        }
        if (cnt >= (lxEnd - lxStart + 1) * 0.88 && (lxEnd - lxStart + 1) >= 24) continue;
        rowCounts[ly] = cnt;
        rowMinX[ly] = rMin;
        rowMaxX[ly] = rMax;
    }
    // 真の内部の大半が reg.rgb と別色なら「塗りつぶし箱」ではなく中空の輪っか・太線枠（丸アイコン・窓枠等）
    if (innerTotal < 16 || innerDiff > innerTotal * 0.52) return [];
    const bands = [];
    for (let ly = 0; ly < rh; ly++) {
        if (rowCounts[ly] < 2) continue;
        const last = bands.at(-1);
        if (last && ly <= last.ly1 + 1) {
            last.ly1 = ly + 1;
            if (rowMinX[ly] < last.lx0) last.lx0 = rowMinX[ly];
            if (rowMaxX[ly] + 1 > last.lx1) last.lx1 = rowMaxX[ly] + 1;
            last.inkCount += rowCounts[ly];
        } else {
            bands.push({ lx0: rowMinX[ly], lx1: rowMaxX[ly] + 1, ly0: ly, ly1: ly + 1, inkCount: rowCounts[ly] });
        }
    }
    const out = [];
    for (const b of bands) {
        const bw = b.lx1 - b.lx0, bh = b.ly1 - b.ly0;
        if (bh < 6 || bw < 4 || b.inkCount < 8) continue;
        out.push({
            x0: reg.x0 + b.lx0, y0: reg.y0 + b.ly0,
            x1: reg.x0 + b.lx1, y1: reg.y0 + b.ly1,
            bgRgb: reg.rgb
        });
    }
    return out;
}

function detectDiagramLayout(stats) {
    const { pixels, width, height, baseRgb } = stats;
    if (width < 80 || height < 24) return null;

    const { regions, ids: regionIds, nonBg } = findUniformColorRegions(stats);
    const consumed = new Uint8Array(width * height);
    // 認識用切り出し時に白で消去すべき非テキスト画素（アイコン・棒グラフ棒・枠線・ひし形輪郭・矢印）を記録する
    const eraseMask = new Uint8Array(width * height);
    const markConsumed = (x0, y0, x1, y1, pad = 2, erase = false) => {
        const ax0 = Math.max(0, x0 - pad), ay0 = Math.max(0, y0 - pad);
        const ax1 = Math.min(width, x1 + pad), ay1 = Math.min(height, y1 + pad);
        for (let y = ay0; y < ay1; y++) {
            const s = y * width + ax0, e = y * width + ax1;
            consumed.fill(1, s, e);
            if (erase) eraseMask.fill(1, s, e);
        }
    };

    const nodes = [];
    const colorBoxBounds = [];
    const iconBounds = [];
    let solidNonTextCount = 0;
    let colorBoxCount = 0;
    let strongColorBox = false;
    let iconCount = 0;
    let outlineFrameCount = 0;

    // 塗りつぶし面を優先するため fillRatio*面積 で優先評価（薄い外枠より中の塗り面を先に取る）
    regions.sort((a, b) => (b.count) - (a.count));

    for (const reg of regions) {
        const cx = (reg.x0 + reg.x1) >> 1, cy = (reg.y0 + reg.y1) >> 1;
        if (consumed[cy * width + cx]) continue;
        if (colorBoxBounds.some(b => boxOverlapRatio(b, reg) >= 0.35)) continue;

        // (A) 大きな塗りつぶし色帯の中の入れ子白ボックス群（階層図・構成図の層）
        // 細い線画ネットワーク（fillRatio < 0.18）の間の白余白を入れ子カードと誤認しない
        if (reg.w >= 130 && reg.h >= 26 && reg.fillRatio >= 0.18 && reg.w * reg.h >= width * height * 0.14) {
            const nested = findNestedWhiteBoxes(pixels, width, height, reg);
            if (nested.length >= 2) {
                colorBoxCount += nested.length;
                strongColorBox = true;
                const nestedMinX = Math.min(...nested.map(n => n.x0));
                if (nestedMinX - reg.x0 >= 26) {
                    const leftBands = extractBoxTextBands(pixels, width, height,
                        reg.x0 + 2, reg.y0 + 2, nestedMinX - 2, reg.y1 - 2, { bgRgb: reg.rgb, threshold: 34 });
                    if (leftBands.length) {
                        nodes.push({ x0: reg.x0, y0: reg.y0, x1: nestedMinX, y1: reg.y1, bands: leftBands });
                        colorBoxCount++;
                    }
                }
                for (const nb of nested) nodes.push(nb);
                colorBoxBounds.push(reg);
                markConsumed(reg.x0, reg.y0, reg.x1, reg.y1, 3);
                continue;
            }
        }

        // (B) 塗りつぶしテキストコンテナ（色付きボックス・角丸・吹き出し・バナー）
        // 連結成分の真の内部領域からテキスト行を抽出することで、角丸や楕円の四隅白背景を除外する。
        if (reg.w >= 26 && reg.h >= 16 && reg.fillRatio >= 0.25) {
            const bands = extractColorRegionTextBands(pixels, width, height, reg, regionIds);
            const bandArea = bands.reduce((s, b) => s + (b.x1 - b.x0) * (b.y1 - b.y0), 0);
            const hasValidText = bands.length > 0 && bands.length <= 8
                && bandArea >= 24 && bandArea <= reg.w * reg.h * 0.78
                && bands.every(b => (b.y1 - b.y0) <= 44);
            if (hasValidText) {
                nodes.push({ x0: reg.x0, y0: reg.y0, x1: reg.x1, y1: reg.y1, bands });
                colorBoxCount++;
                const bgLumDiff = Math.abs(rgbLum(reg.rgb[0], reg.rgb[1], reg.rgb[2]) - rgbLum(baseRgb[0], baseRgb[1], baseRgb[2]));
                if (reg.w * reg.h >= 2400 && (reg.sat >= 35 || bgLumDiff >= 55)) strongColorBox = true;
                colorBoxBounds.push(reg);
                // 外周パディングは 2px に留め、見出し帯の直下にある本文1行目を巻き込まない
                markConsumed(reg.x0, reg.y0, reg.x1, reg.y1, 2, false);
                continue;
            }
        }

        // (C) 非テキストのベタ塗り矩形（棒グラフの棒・凡例色四角）
        if (reg.fillRatio >= 0.65 && reg.w >= 8 && reg.h >= 8
            && (reg.sat >= 20 || reg.w >= 20 || reg.h >= 24)) {
            solidNonTextCount++;
            markConsumed(reg.x0, reg.y0, reg.x1, reg.y1, 2, true);
            continue;
        }

        // (D) 高彩度アイコン（青・緑・赤等の正方形図形アイコン：内部白図柄も含め丸ごと消去）
        if (reg.sat >= 45 && reg.w >= 14 && reg.w <= 64 && reg.h >= 14 && reg.h <= 64
            && reg.w / reg.h >= 0.48 && reg.w / reg.h <= 2.1 && reg.fillRatio >= 0.18) {
            iconCount++;
            iconBounds.push(reg);
            markConsumed(reg.x0, reg.y0, reg.x1, reg.y1, 2, true);
        }
    }

    // 同じ垂直 X 帯に 3 個以上のアイコンが縦並びしている場合（アイコン凡例リスト）、
    // そのアイコン列 X 帯の残余無彩色パーツ（アイコンの枠線・歯車・影等）も丸ごと非テキストとして消去する。
    if (iconBounds.length >= 3) {
        const centers = iconBounds.map(b => (b.x0 + b.x1) / 2).sort((a, b) => a - b);
        const medCx = centers[centers.length >> 1];
        const aligned = iconBounds.filter(b => Math.abs((b.x0 + b.x1) / 2 - medCx) <= 20);
        if (aligned.length >= 3) {
            const colX0 = Math.min(...aligned.map(b => b.x0));
            const colX1 = Math.max(...aligned.map(b => b.x1));
            const colW = colX1 - colX0;
            if (colW <= width * 0.35) {
                markConsumed(colX0, 0, colX1, height, 3, true);
            }
        }
    }

    const remMask = new Uint8Array(width * height);
    for (let p = 0; p < remMask.length; p++) {
        if (!consumed[p] && nonBg[p]) remMask[p] = 1;
    }

    const { comps, ids } = labelMaskComponents(remMask, width, height, 2500);

    // 残余成分から標準字高 medH を推定し、通常フォントの長音や大漢字を枠/矢印と誤認しないようにする
    const glyphHeights = comps
        .filter(c => c.w >= 3 && c.w <= 42 && c.h >= 6 && c.h <= 42)
        .map(c => c.h)
        .sort((a, b) => a - b);
    const medH = glyphHeights.length >= 4 ? glyphHeights[glyphHeights.length >> 1] : 14;

    const erasedIds = new Set();
    const outlineFrames = [];

    for (const c of comps) {
        const fill = c.count / (c.w * c.h);
        // 既に採用した色ボックスの外周に張り付いた枠線・吹き出しの尻尾だけを除去する。
        // 見出し帯の直下に並ぶ本文文字（高さが通常字高帯で彩度が低い独立文字）は絶対に消さない。
        const nearBox = colorBoxBounds.some(b => {
            const bw = b.x1 - b.x0, bh = b.y1 - b.y0;
            const sideAdjacent = c.y0 <= b.y1 + 6 && c.y1 >= b.y0 - 6
                && ((c.x0 >= b.x1 - 4 && c.x0 <= b.x1 + 18) || (c.x1 <= b.x0 + 4 && c.x1 >= b.x0 - 18));
            const borderTouch = c.x0 <= b.x1 + 6 && c.x1 >= b.x0 - 6 && c.y0 <= b.y1 + 6 && c.y1 >= b.y0 - 6;
            // 表示倍率の変化に追従するよう、吹き出し先端・外周装飾片の上限を親ボックス寸法比で定義する
            const maxTipW = Math.min(28, Math.max(18, Math.round(bw * 0.18)));
            const maxTipH = Math.min(14, Math.max(10, Math.round(bh * 0.16)));
            const tinyDecorTip = c.w <= maxTipW && c.h <= maxTipH;
            return (borderTouch && (fill <= 0.32 || c.w >= 28 || c.h >= 28 || tinyDecorTip))
                || (sideAdjacent && tinyDecorTip);
        });
        const isLongLine = (c.w >= Math.max(60, medH * 3.5) && c.h <= 5)
            || (c.h >= Math.max(60, medH * 3.5) && c.w <= 5);
        // 大枠（角丸・ひし形・矩形枠・吹き出し枠）: 内部に別の成分を2個以上内包することを要求
        let isLargeOutline = false;
        if (!nearBox && c.w >= Math.max(36, medH * 2.0) && c.h >= Math.max(22, medH * 1.3) && fill <= 0.22) {
            let innerCount = 0;
            for (const other of comps) {
                if (other === c) continue;
                if (other.x0 > c.x0 + 1 && other.x1 < c.x1 - 1 && other.y0 > c.y0 + 1 && other.y1 < c.y1 - 1) {
                    innerCount++;
                    if (innerCount >= 2) break;
                }
            }
            if (innerCount >= 2) isLargeOutline = true;
        }
        const isConnector = Math.max(c.w, c.h) >= Math.max(32, medH * 2.1) && Math.min(c.w, c.h) <= Math.max(18, medH)
            && fill <= 0.28 && (c.w >= c.h * 3.0 || c.h >= c.w * 3.0);

        if (nearBox || isLongLine || isLargeOutline || isConnector) {
            erasedIds.add(c.id);
            if (!nearBox) outlineFrameCount++;
            if (isLargeOutline) outlineFrames.push(c);
        }
    }

    // 厳格な図解証拠チェック（通常の白黒記事・縦書き小説での誤爆を構造的にゼロ保証）:
    const hasDiagramEvidence = colorBoxCount >= 2
        || strongColorBox
        || solidNonTextCount >= 2
        || iconCount >= 3
        || outlineFrames.length >= 2;
    if (!hasDiagramEvidence) return null;

    const textMask = new Uint8Array(width * height);
    for (let p = 0; p < textMask.length; p++) {
        if (!remMask[p]) continue;
        if (erasedIds.has(ids[p])) {
            // 枠線・ひし形斜め線・矢印とその1pxアンチエイリアス縁も認識切り出し時に白消しする
            eraseMask[p] = 1;
            const x = p % width, y = (p / width) | 0;
            if (x > 0) eraseMask[p - 1] = 1;
            if (x + 1 < width) eraseMask[p + 1] = 1;
            if (y > 0) eraseMask[p - width] = 1;
            if (y + 1 < height) eraseMask[p + width] = 1;
        } else {
            textMask[p] = 1;
        }
    }

    const usedTextPx = new Uint8Array(width * height);
    outlineFrames.sort((a, b) => (a.w * a.h) - (b.w * b.h));
    for (const f of outlineFrames) {
        const ix0 = f.x0 + 3, iy0 = f.y0 + 3, ix1 = f.x1 - 3, iy1 = f.y1 - 3;
        if (ix1 - ix0 < 12 || iy1 - iy0 < 10) continue;
        const innerNodes = nodes.filter(n => n.x0 >= f.x0 && n.x1 <= f.x1 && n.y0 >= f.y0 && n.y1 <= f.y1);
        if (innerNodes.length >= 2) continue;

        // 正方形に近い閉図形アイコン（二重楕円・菱形+丸・家など）の内部図柄をテキスト枠と誤認しない
        if (f.w / f.h <= 1.65 && f.h >= 40 && f.w <= 130) {
            const innerComps = comps.filter(c => c !== f && !erasedIds.has(c.id)
                && c.x0 > f.x0 + 1 && c.x1 < f.x1 - 1 && c.y0 > f.y0 + 1 && c.y1 < f.y1 - 1);
            const hasLargeHollowFigure = innerComps.some(c =>
                Math.max(c.w, c.h) >= Math.max(32, medH * 1.75) && c.count / (c.w * c.h) <= 0.32);
            const glyphLikeCount = innerComps.filter(c =>
                c.w <= Math.max(32, medH * 1.8) && c.h <= Math.max(32, medH * 1.6) && c.count >= 4).length;
            if (hasLargeHollowFigure || glyphLikeCount <= 1) {
                for (let y = iy0; y < iy1; y++) {
                    usedTextPx.fill(1, y * width + ix0, y * width + ix1);
                    eraseMask.fill(1, y * width + ix0, y * width + ix1);
                }
                continue;
            }
        }

        const bands = gridTextBands(textMask, width, ix0, iy0, ix1, iy1)
            .filter(b => b.y1 - b.y0 >= 6 && b.x1 - b.x0 >= 2 && b.y1 - b.y0 <= 46);
        if (!bands.length || bands.length > 8) continue;
        if (f.w >= width * 0.78 && f.h >= height * 0.55 && bands.length >= 4) continue;
        const boxBands = bands.map(b => ({
            ...b,
            bgRgb: estimateBoxBgRgb(pixels, width, height,
                Math.max(ix0, b.x0 - 2), Math.max(iy0, b.y0 - 2),
                Math.min(ix1, b.x1 + 2), Math.min(iy1, b.y1 + 2))
        }));
        nodes.push({ x0: f.x0, y0: f.y0, x1: f.x1, y1: f.y1, bands: boxBands });
        for (let y = iy0; y < iy1; y++) usedTextPx.fill(1, y * width + ix0, y * width + ix1);
    }

    const freeMask = new Uint8Array(width * height);
    for (let p = 0; p < freeMask.length; p++) {
        if (textMask[p] && !usedTextPx[p]) freeMask[p] = 1;
    }
    const { comps: glyphComps } = labelMaskComponents(freeMask, width, height, 2000);
    const validGlyphs = glyphComps.filter(c => c.w <= 64 && c.h <= 52 && c.count >= 3 && (c.w >= 2 || c.h >= 5));

    validGlyphs.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const lineClusters = [];
    for (const g of validGlyphs) {
        let best = null, bestDist = Infinity;
        for (const cl of lineClusters) {
            const ovY = Math.min(cl.y1, g.y1) - Math.max(cl.y0, g.y0);
            const refH = Math.max(cl.y1 - cl.y0, g.h);
            const minH = Math.min(cl.y1 - cl.y0, g.h);
            const sameRow = ovY >= Math.max(1, minH * 0.25) || (g.y0 >= cl.y0 - 2 && g.y1 <= cl.y1 + 2);
            if (!sameRow || refH > 46) continue;
            const gapX = g.x0 >= cl.x1 ? g.x0 - cl.x1 : (cl.x0 >= g.x1 ? cl.x0 - g.x1 : 0);
            if (gapX <= Math.max(14, Math.round(refH * 1.25)) && gapX < bestDist) {
                bestDist = gapX;
                best = cl;
            }
        }
        if (best) {
            best.x0 = Math.min(best.x0, g.x0); best.y0 = Math.min(best.y0, g.y0);
            best.x1 = Math.max(best.x1, g.x1); best.y1 = Math.max(best.y1, g.y1);
            best.count += g.count;
        } else {
            lineClusters.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, count: g.count });
        }
    }

    lineClusters.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const mergedLines = [];
    for (const cl of lineClusters) {
        if (cl.y1 - cl.y0 < 6 || cl.x1 - cl.x0 < 2 || cl.count < 5) continue;
        if (nodes.some(n => boxOverlapRatio(n, cl) >= 0.35)) continue;
        let joined = false;
        for (const m of mergedLines) {
            const ovY = Math.min(m.y1, cl.y1) - Math.max(m.y0, cl.y0);
            const refH = Math.max(m.y1 - m.y0, cl.y1 - cl.y0);
            const gapX = cl.x0 >= m.x1 ? cl.x0 - m.x1 : (m.x0 >= cl.x1 ? m.x0 - cl.x1 : 0);
            if (ovY >= Math.min(m.y1 - m.y0, cl.y1 - cl.y0) * 0.4 && gapX <= Math.max(14, refH * 1.25)) {
                m.x0 = Math.min(m.x0, cl.x0); m.y0 = Math.min(m.y0, cl.y0);
                m.x1 = Math.max(m.x1, cl.x1); m.y1 = Math.max(m.y1, cl.y1);
                m.count += cl.count;
                joined = true;
                break;
            }
        }
        if (!joined) mergedLines.push(cl);
    }

    mergedLines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const freeCells = [];
    for (const ln of mergedLines) {
        const band = {
            x0: ln.x0, y0: ln.y0, x1: ln.x1, y1: ln.y1,
            bgRgb: estimateBoxBgRgb(pixels, width, height,
                Math.max(0, ln.x0 - 2), Math.max(0, ln.y0 - 2),
                Math.min(width, ln.x1 + 2), Math.min(height, ln.y1 + 2))
        };
        const lh = ln.y1 - ln.y0;
        // 同じ水平位置（左端または中心Xが揃う）に密接して並ぶ折り返し行（本文段落や小ボックス内の2〜3行）を同じセルにまとめる
        let targetCell = null;
        if (iconCount < 3 && solidNonTextCount < 3) {
            for (let idx = freeCells.length - 1; idx >= 0; idx--) {
                const cand = freeCells[idx];
                const last = cand.bands.at(-1);
                const gapY = ln.y0 - last.y1;
                if (gapY < -2 || gapY > Math.max(5, lh * 0.72)) continue;
                const alignedLeft = Math.abs(ln.x0 - last.x0) <= Math.max(10, lh * 1.2)
                    && (last.x1 - last.x0) >= width * 0.42;
                const cx1 = (ln.x0 + ln.x1) / 2, cx0 = (last.x0 + last.x1) / 2;
                const ovX = Math.min(ln.x1, last.x1) - Math.max(ln.x0, last.x0);
                const alignedCenter = ovX >= Math.min(ln.x1 - ln.x0, last.x1 - last.x0) * 0.55
                    && Math.abs(cx1 - cx0) <= Math.max(14, lh * 1.4)
                    && Math.abs(lh - (last.y1 - last.y0)) <= 4;
                if (alignedLeft || alignedCenter) {
                    targetCell = cand;
                    break;
                }
            }
        }
        if (targetCell) {
            targetCell.bands.push(band);
            targetCell.x0 = Math.min(targetCell.x0, band.x0);
            targetCell.x1 = Math.max(targetCell.x1, band.x1);
            targetCell.y1 = Math.max(targetCell.y1, band.y1);
        } else {
            freeCells.push({ x0: band.x0, y0: band.y0, x1: band.x1, y1: band.y1, bands: [band] });
        }
    }

    const allNodes = [...nodes, ...freeCells].filter(n => n.bands.length > 0);
    if (allNodes.length < 2) return null;
    if (allNodes.reduce((s, n) => s + n.bands.length, 0) > OCR_LAYOUT_MAX_STRIPS) return null;
    // 色面・図形・アイコンが無く、枠線だけで発火した白黒画面で、枠付き要素が全体の少数
    // （例: 通常のメニュー/ダイアログ一覧の下隅にあるOK/キャンセルボタン2個）なら図解扱いしない
    const outlineOnly = colorBoxCount < 2 && !strongColorBox && solidNonTextCount < 2 && iconCount < 3;
    if (outlineOnly && outlineFrames.length < 4 && nodes.length < allNodes.length * 0.35) return null;

    return {
        kind: "diagram",
        boxes: sortNodesReadingOrder(allNodes, width),
        eraseMask,
        solidNonTextCount,
        colorBoxCount,
        iconCount
    };
}

// --- 5. プリミティブ3: 複数カラム検出（完全貫通ガター＋段落折り返し証拠 XY-Cut） ---

function detectMultiColumn(stats, isVerticalText) {
    const { pixels, width, height, baseRgb } = stats;
    if (isVerticalText || width < 280 || height < 95) return null;

    const br = baseRgb[0], bg = baseRgb[1], bb = baseRgb[2];
    const colInk = new Int32Array(width);
    for (let y = 3; y < height - 3; y++) {
        const off = y * width;
        for (let x = 0; x < width; x++) {
            const i = (off + x) << 2;
            if (pixels[i + 3] < 200) continue;
            if (rgbDist(pixels[i], pixels[i + 1], pixels[i + 2], br, bg, bb) >= 24) colInk[x]++;
        }
    }

    let bestGutter = null;
    const minX = Math.floor(width * 0.24), maxX = Math.ceil(width * 0.76);
    // カラム間の仕切り余白では極小の装飾線・枠角が数pxだけ入ることがあるため高さの 3% 以下を許容する。
    // 単一本文では全行が中央を貫通するため colInk[x] >= height * 0.20 以上になり誤爆しない。
    const maxGutterInk = Math.max(2, Math.floor(height * 0.03));
    for (let x = minX; x < maxX;) {
        if (colInk[x] > maxGutterInk) { x++; continue; }
        const start = x;
        while (x < maxX && colInk[x] <= maxGutterInk) x++;
        const gw = x - start;
        if (gw >= 16 && (!bestGutter || gw > bestGutter.w)) {
            bestGutter = { x0: start, x1: x, w: gw };
        }
    }
    if (!bestGutter) return null;

    const extractColumnCells = (cx0, cx1) => {
        const hSeps = findHorizontalSeparators(stats, cx0 + 2, cx1 - 2);
        const yRanges = [];
        let curY = 0;
        for (const s of hSeps) {
            if (s.lo - curY >= 14) yRanges.push([curY, s.lo]);
            curY = s.hi;
        }
        if (height - curY >= 14) yRanges.push([curY, height]);
        if (!yRanges.length) yRanges.push([0, height]);

        const allBands = [];
        for (const [ry0, ry1] of yRanges) {
            allBands.push(...extractBoxTextBands(pixels, width, height, cx0, ry0, cx1, ry1, { insetX: 2, insetY: 1, perBandBg: true }));
        }
        if (!allBands.length) return [];
        const heights = allBands.map(b => b.y1 - b.y0).sort((a, b) => a - b);
        const medH = heights[heights.length >> 1] || 14;
        const cells = [];
        for (const b of allBands) {
            const prev = cells.at(-1);
            if (!prev) { cells.push({ bands: [b] }); continue; }
            const last = prev.bands.at(-1);
            const gap = b.y0 - last.y1;
            const bgChanged = rgbDist(b.bgRgb[0], b.bgRgb[1], b.bgRgb[2],
                last.bgRgb[0], last.bgRgb[1], last.bgRgb[2]) >= 28;
            const prevShort = (last.x1 - last.x0) < (cx1 - cx0) * 0.62;
            const indentShift = Math.abs(b.x0 - last.x0) > medH * 1.1;
            if (gap > medH * 0.72 || bgChanged || prevShort || indentShift) cells.push({ bands: [b] });
            else prev.bands.push(b);
        }
        return cells;
    };

    const leftCells = extractColumnCells(0, bestGutter.x0);
    const rightCells = extractColumnCells(bestGutter.x1, width);
    const leftLines = leftCells.reduce((s, c) => s + c.bands.length, 0);
    const rightLines = rightCells.reduce((s, c) => s + c.bands.length, 0);
    if (leftLines < 3 || rightLines < 2) return null;

    // 複数カラム文書には少なくとも片側に「段落折り返し（1セルに2行以上）」が存在する。
    // 1行ずつの短いラベルと設定値が横に並ぶUI一覧（横読みすべき画面）への誤爆を防ぐ。
    const hasParagraphWrap = leftCells.some(c => c.bands.length >= 2) || rightCells.some(c => c.bands.length >= 2);
    if (!hasParagraphWrap) return null;

    const allH = [...leftCells, ...rightCells].flatMap(c => c.bands.map(b => b.y1 - b.y0)).sort((a, b) => a - b);
    const medH = allH[allH.length >> 1] || 14;
    if (bestGutter.w < medH * 1.35) return null;

    const boxes = [...leftCells, ...rightCells];
    if (boxes.reduce((s, b) => s + b.bands.length, 0) > OCR_LAYOUT_MAX_STRIPS) return null;
    return { kind: "multicolumn", boxes };
}

// --- 6. プリミティブ4: 点線リーダー付き目次・項目一覧 ---

function detectDotLeaderList(stats, isVerticalText) {
    const { pixels, width, height, baseRgb } = stats;
    if (isVerticalText || width < 160 || height < 40) return null;
    const bands = extractBoxTextBands(pixels, width, height, 0, 0, width, height, { bgRgb: baseRgb, perBandBg: true });
    if (bands.length < 2 || bands.length > OCR_LAYOUT_MAX_STRIPS) return null;
    const leaderBands = bands.filter(b => b.eraseSpans?.length && (b.y1 - b.y0) <= 32);
    // 縦書き本文のルビ等での誤爆を防ぐため、全行の 30% 以上かつ最低2行が点線リーダーを持つことを要求
    if (leaderBands.length < 2 || leaderBands.length < bands.length * 0.3) return null;
    return { kind: "dot-leader-list", boxes: bands.map(b => ({ bands: [b] })) };
}

// --- 7. 統一エントリポイント ---

function findUniversalOcrLayout(sourceCanvas) {
    const { width, height } = sourceCanvas;
    if (width < 60 || height < 24 || width * height > OCR_LAYOUT_MAX_AREA) return null;

    const isVerticalText = typeof detectTextOrientation === "function"
        && detectTextOrientation(sourceCanvas).orientation === "vertical";
    const stats = buildImageStats(sourceCanvas);

    // 1. 点線リーダー目次
    const dotList = detectDotLeaderList(stats, isVerticalText);
    if (dotList) return dotList;

    // 2. 汎用テーブル（単一行複数列・結合セル・色背景混在・薄罫線・外枠なし表）
    const table = detectUniversalTable(stats, isVerticalText);
    if (table) return table;

    // 3. 棒グラフ・高彩度アイコン凡例は複数カラムに先取りされないよう優先検査する
    const diagram = detectDiagramLayout(stats);
    if (diagram && (diagram.solidNonTextCount >= 4 || diagram.iconCount >= 3)) {
        return diagram;
    }

    // 4. 複数カラム（完全貫通垂直ガター＋段落折り返し；2カラムPDF内の色枠で図解へ誤吸収させない）
    const multicol = detectMultiColumn(stats, isVerticalText);
    if (multicol) return multicol;

    // 5. 色ボックス・吹き出し・階層図・フローチャート・分岐図等の汎用図解
    if (diagram) return diagram;

    return null;
}

// --- 7.5 縦書き中の90度時計回り回転英数字（例: Python 3.14 等）の局所復元 ---
// 縦書きモデル（jpn_vert）は横向きに90度回転して埋め込まれた英単語・バージョン番号を
// 崩れた低確信度の仮名・記号列として出力する。連続する低確信度区間を反時計回りに90度
// 回転して横書きモデル（jpn, SINGLE_LINE）で再認識し、英数字主体の高確信度結果が
// 得られた場合のみ安全に置換する（日本語小説の通常縦書きには影響しない）。
async function refineVerticalRotatedLatin(sourceCanvas, blocks, insets, workerProvider, blockScale = 1) {
    if (!sourceCanvas || !blocks?.length || typeof workerProvider !== "function") return 0;
    const scaleDiv = blockScale > 0 ? blockScale : 1;
    const ox = insets?.left || 0, oy = insets?.top || 0;
    const sw = sourceCanvas.width, sh = sourceCanvas.height;
    const candidates = [];

    forEachOcrLine(blocks, (line) => {
        const words = line.words || [];
        const syms = [];
        for (const w of words) {
            for (const s of (w.symbols || [])) {
                if (s && s.bbox && s.text && s.text.trim()) syms.push({ sym: s, word: w });
            }
        }
        if (syms.length < 3) return;
        // 低確信度または非かな漢字の連続区間を抽出
        let run = [];
        const flush = () => {
            if (run.length >= 3) {
                let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, confSum = 0;
                for (const item of run) {
                    const b = item.sym.bbox;
                    if (b.x0 < x0) x0 = b.x0;
                    if (b.y0 < y0) y0 = b.y0;
                    if (b.x1 > x1) x1 = b.x1;
                    if (b.y1 > y1) y1 = b.y1;
                    confSum += item.sym.confidence || 0;
                }
                // 拡大版/二値化版 (blockScale = 2 等) の bbox を原寸 sourceCanvas 座標へ正しく逆変換する
                const bx0 = Math.max(0, Math.floor(x0 / scaleDiv - ox) - 3);
                const by0 = Math.max(0, Math.floor(y0 / scaleDiv - oy) - 4);
                const bx1 = Math.min(sw, Math.ceil(x1 / scaleDiv - ox) + 3);
                const by1 = Math.min(sh, Math.ceil(y1 / scaleDiv - oy) + 4);
                const bw = bx1 - bx0, bh = by1 - by0;
                const avgConf = confSum / run.length;
                if (bw >= 8 && bh >= 28 && bh >= bw * 1.35 && avgConf < 85) {
                    candidates.push({ run: run.slice(), bx0, by0, bw, bh, avgConf });
                }
            }
            run = [];
        };
        for (const item of syms) {
            const t = item.sym.text.trim();
            const c = item.sym.confidence || 0;
            // 90度回転英数字は縦書きモデルで「っ」「コ」「ミ」「ー」「・」等に化けやすい。
            // 漢字または十分高確信度(>=86)の平仮名・句読点のみを清浄な日本語本文として区間を区切る。
            const isCjkClean = (c >= 82 && /^[\u4E00-\u9FFF。、「」『』（）]$/.test(t))
                || (c >= 88 && /^[\u3042-\u3093]$/.test(t));
            if (!isCjkClean) run.push(item);
            else flush();
        }
        flush();
    });

    if (!candidates.length) return 0;
    const targets = candidates.sort((a, b) => a.avgConf - b.avgConf).slice(0, 4);
    let worker;
    let replaced = 0;
    const touchedWords = new Set();
    try {
        worker = await workerProvider("jpn");
        await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE });
        for (const t of targets) {
            const scale = Math.max(2, Math.min(3, Math.round(30 / Math.max(10, t.bw))));
            const rotW = Math.round(t.bh * scale);
            const rotH = Math.round(t.bw * scale);
            const pad = 16;
            const { canvas, ctx } = createSmoothOcrCanvas(rotW + pad * 2, rotH + pad * 2);
            ctx.fillStyle = "white";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.save();
            // 90度時計回り回転済みの縦帯を反時計回りに90度戻して横書き化
            ctx.translate(pad, pad + rotH);
            ctx.rotate(-Math.PI / 2);
            ctx.drawImage(sourceCanvas, t.bx0, t.by0, t.bw, t.bh, 0, 0, rotH, rotW);
            ctx.restore();
            const { data } = await worker.recognize(canvas, {}, { text: true });
            const outText = (data.text || "").replace(/\s+/g, " ").trim();
            const compact = outText.replace(/\s/g, "");
            const latinCount = (compact.match(/[A-Za-z0-9]/g) || []).length;
            if (compact.length >= 3 && latinCount >= compact.length * 0.55
                && (data.confidence || 0) >= 75 && (data.confidence || 0) >= t.avgConf + 8) {
                t.run[0].sym.text = outText;
                touchedWords.add(t.run[0].word);
                for (let k = 1; k < t.run.length; k++) {
                    t.run[k].sym.text = "";
                    touchedWords.add(t.run[k].word);
                }
                replaced++;
            }
        }
    } catch {
        return 0;
    } finally {
        if (worker) {
            try {
                await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK });
            } catch {
                workerProvider.invalidate?.("jpn", worker);
            }
        }
    }
    if (replaced > 0 && typeof rebuildOcrWordTexts === "function") {
        rebuildOcrWordTexts(touchedWords);
    }
    return replaced;
}

// --- 8. 局所色差・自動極性正規化バッチ認識 ---

function renderNormalizedBandCanvas(pixels, width, height, band, eraseMask = null) {
    const pad = 2;
    const sx0 = Math.max(0, band.x0 - pad), sy0 = Math.max(0, band.y0 - pad);
    const sx1 = Math.min(width, band.x1 + pad), sy1 = Math.min(height, band.y1 + pad);
    const sw = sx1 - sx0, sh = sy1 - sy0;
    if (sw < 2 || sh < 2) return null;

    const bg = band.bgRgb || estimateBoxBgRgb(pixels, width, height, sx0, sy0, sx1, sy1);
    const br = bg[0], bgG = bg[1], bb = bg[2];
    const bgLum = rgbLum(br, bgG, bb);
    const bgSat = rgbSat(br, bgG, bb);

    const dists = new Uint8Array(sw * sh);
    let maxDist = 0, fgLumSum = 0, fgCount = 0;

    for (let ly = 0; ly < sh; ly++) {
        const rowOff = (sy0 + ly) * width + sx0;
        const mOff = ly * sw;
        for (let lx = 0; lx < sw; lx++) {
            const gp = rowOff + lx;
            if (eraseMask && eraseMask[gp]) continue;
            const i = gp << 2;
            const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
            const d = rgbDist(r, g, b, br, bgG, bb);
            dists[mOff + lx] = d;
            if (d > maxDist) maxDist = d;
            if (d >= 32) { fgLumSum += rgbLum(r, g, b); fgCount++; }
        }
    }

    const canvas = createOcrCanvas(sw, sh);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const img = ctx.createImageData(sw, sh);
    const out = img.data;

    const fgMeanLum = fgCount > 0 ? fgLumSum / fgCount : 0;
    const plainDarkOnLight = bgLum >= 205 && bgSat <= 24 && fgMeanLum < bgLum - 40;
    // 色背景上の微細なグラデーション・JPEGノイズによる幻覚文字を防ぐため、色差 24 以下を純白に落とす
    const normDenom = Math.max(72, maxDist - 22);

    for (let ly = 0; ly < sh; ly++) {
        const rowOff = (sy0 + ly) * width;
        const mOff = ly * sw;
        for (let lx = 0; lx < sw; lx++) {
            const p = mOff + lx;
            const gx = sx0 + lx;
            const gp = rowOff + gx;
            const erased = (eraseMask && eraseMask[gp])
                || band.eraseSpans?.some(([ex0, ex1]) => gx >= ex0 && gx <= ex1);
            let gray;
            if (erased) {
                gray = 255;
            } else if (plainDarkOnLight) {
                const i = gp << 2;
                const l = rgbLum(pixels[i], pixels[i + 1], pixels[i + 2]);
                gray = l >= bgLum - 12 ? 255 : Math.max(0, Math.min(255, Math.round((l / Math.max(1, bgLum)) * 255)));
            } else {
                const d = dists[p];
                if (d <= 24) gray = 255;
                else {
                    const s = Math.min(1, (d - 22) / normDenom);
                    gray = Math.max(0, Math.min(255, Math.round(255 * (1 - s))));
                }
            }
            const o = p << 2;
            out[o] = out[o + 1] = out[o + 2] = gray;
            out[o + 3] = 255;
        }
    }
    ctx.putImageData(img, 0, 0);
    return canvas;
}

async function retrySingleNormalizedStrip(stripCanvas, scale, worker) {
    const dw = Math.max(8, Math.round(stripCanvas.width * scale));
    const dh = Math.max(10, Math.round(stripCanvas.height * scale));
    const pad = 16;
    const { canvas, ctx } = createSmoothOcrCanvas(dw + pad * 2, dh + pad * 2, true);
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(stripCanvas, 0, 0, stripCanvas.width, stripCanvas.height, pad, pad, dw, dh);
    const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
    return data;
}

async function recognizeUniversalOcrLayout(layout, sourceCanvas, worker, budget = null) {
    if (!layout?.boxes?.length) return null;
    const pixels = readOcrCanvasPixels(sourceCanvas);
    const { width, height } = sourceCanvas;

    const allStrips = [];
    for (let cellIdx = 0; cellIdx < layout.boxes.length; cellIdx++) {
        const box = layout.boxes[cellIdx];
        for (const band of box.bands) {
            const normCanvas = renderNormalizedBandCanvas(pixels, width, height, band, layout.eraseMask || null);
            if (!normCanvas) continue;
            const rawH = Math.max(6, band.y1 - band.y0);
            const scale = Math.max(1.25, Math.min(3.0, OCR_LAYOUT_TARGET_LINE_PX / rawH));
            const dw = Math.max(8, Math.round(normCanvas.width * scale));
            const dh = Math.max(10, Math.round(normCanvas.height * scale));
            if (dw + OCR_LAYOUT_BATCH_GAP * 2 > OCR_LAYOUT_BATCH_MAX_DIM) continue;
            allStrips.push({ cellIdx, band, normCanvas, scale, dw, dh, text: "", confidence: 0 });
        }
    }
    if (!allStrips.length || allStrips.length > OCR_LAYOUT_MAX_STRIPS) return null;

    const batches = [];
    let cur = { strips: [], width: 0, height: OCR_LAYOUT_BATCH_GAP };
    for (const s of allStrips) {
        const nextW = Math.max(cur.width, s.dw + OCR_LAYOUT_BATCH_GAP * 2);
        const nextH = cur.height + s.dh + OCR_LAYOUT_BATCH_GAP;
        if (cur.strips.length > 0
            && (nextW * nextH > OCR_LAYOUT_BATCH_MAX_PIXELS || nextH > OCR_LAYOUT_BATCH_MAX_DIM)) {
            batches.push(cur);
            cur = { strips: [], width: 0, height: OCR_LAYOUT_BATCH_GAP };
        }
        s.top = cur.height;
        cur.strips.push(s);
        cur.width = Math.max(cur.width, s.dw + OCR_LAYOUT_BATCH_GAP * 2);
        cur.height += s.dh + OCR_LAYOUT_BATCH_GAP;
    }
    if (cur.strips.length) batches.push(cur);
    if (batches.length > 3) return null;

    for (const batch of batches) {
        if (budget && (!budget.remaining || Date.now() >= budget.deadline)) return null;
        const { canvas, ctx } = createSmoothOcrCanvas(batch.width, batch.height);
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, batch.width, batch.height);
        for (const s of batch.strips) {
            ctx.drawImage(s.normCanvas, 0, 0, s.normCanvas.width, s.normCanvas.height,
                OCR_LAYOUT_BATCH_GAP, s.top, s.dw, s.dh);
        }
        if (budget) budget.remaining--;
        const { data } = await worker.recognize(canvas, {}, { text: true, blocks: true });
        forEachOcrLine(data.blocks, (line) => {
            if (!line.bbox || !line.text?.trim()) return;
            const cy = (line.bbox.y0 + line.bbox.y1) / 2;
            const target = batch.strips.find(s => cy >= s.top - 6 && cy <= s.top + s.dh + 6);
            if (!target) return;
            const t = line.text.trim();
            if (!target.text) {
                target.text = t;
                target.confidence = line.confidence || 0;
            } else {
                target.text += " " + t;
                target.confidence = Math.min(target.confidence, line.confidence || 0);
            }
        });
    }

    const weakStrips = allStrips
        .filter(s => !s.text || s.confidence < 62)
        .slice(0, OCR_LAYOUT_MAX_LOCAL_RETRIES);
    if (weakStrips.length) {
        let switched = false;
        try {
            await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE });
            switched = true;
            for (const s of weakStrips) {
                if (budget && (!budget.remaining || Date.now() >= budget.deadline)) break;
                if (budget) budget.remaining--;
                const altScale = Math.min(3.5, Math.max(2.0, s.scale * 1.25));
                const retry = await retrySingleNormalizedStrip(s.normCanvas, altScale, worker).catch(() => null);
                const retryText = retry?.text?.replace(/\s*\n\s*/g, " ").trim() || "";
                if (retryText && (!s.text || (retry.confidence || 0) >= s.confidence + 5)) {
                    s.text = retryText;
                    s.confidence = retry.confidence || 0;
                }
            }
        } finally {
            if (switched) {
                await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK }).catch(() => {});
            }
        }
    }

    const readableRe = /[\p{L}\p{N}]/u;
    const validStrips = allStrips.filter(s => readableRe.test(s.text));
    if (!validStrips.length || validStrips.length < allStrips.length * 0.55) return null;
    const avgConf = validStrips.reduce((sum, s) => sum + s.confidence, 0) / validStrips.length;
    if (avgConf < 48) return null;

    const cellLines = layout.boxes.map(() => []);
    for (const s of allStrips) {
        if (s.text && readableRe.test(s.text)) cellLines[s.cellIdx].push(s.text);
    }
    const cells = cellLines.map(lines => lines.join("\n")).filter(Boolean);
    if (!cells.length) return null;
    return {
        cells,
        text: cells.join("\n\n"),
        confidence: Math.round(avgConf)
    };
}

globalThis.findUniversalOcrLayout = findUniversalOcrLayout;
globalThis.recognizeUniversalOcrLayout = recognizeUniversalOcrLayout;
globalThis.refineVerticalRotatedLatin = refineVerticalRotatedLatin;
globalThis.VVRadioOcrLayout = {
    rgbDist,
    estimateBoxBgRgb,
    extractBoxTextBands,
    findDotLeaderSpans,
    detectUniversalTable,
    detectMultiColumn,
    detectDiagramLayout,
    detectDotLeaderList,
    findUniversalOcrLayout,
    renderNormalizedBandCanvas,
    recognizeUniversalOcrLayout,
    refineVerticalRotatedLatin
};

})();
