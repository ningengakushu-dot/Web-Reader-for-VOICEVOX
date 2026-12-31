// 読み上げ精度・構造認識・区切り・音声自然さ・性能の総合評価指標モジュール。
// 文字認識の正確性と読み上げの自然さ（区切り・間・順序・モーラ読み）を独立して評価する。

/**
 * 評価用のテキスト正規化（表記揺れのうち読み上げに影響しない空白・全角半角括弧等を揃える）。
 */
export function normalizeForTextEval(text) {
    return String(text || "")
        .normalize("NFKC")
        .replace(/[\r\n]+/g, "\n")
        .replace(/[ \t\u3000]+/g, " ")
        .replace(/[「」『』（）()【】［］\[\]]/g, ch => ({
            "「": "(", "」": ")", "『": "(", "』": ")",
            "（": "(", "）": ")", "【": "(", "】": ")",
            "［": "(", "］": ")", "[": "(", "]": ")"
        }[ch] || ch))
        .trim();
}

/**
 * 記号・空白・改行を除いた実質テキスト（文字誤り率・読み落とし率の本質比較用）。
 */
export function compactReadableChars(text) {
    return normalizeForTextEval(text)
        .replace(/[^\p{L}\p{N}]/gu, "");
}

/**
 * レーベンシュタイン編集距離と操作内訳（置換 S・削除 D・挿入 I）を計算する。
 * @param {string[]} ref
 * @param {string[]} hyp
 */
export function editOperations(ref, hyp) {
    const n = ref.length;
    const m = hyp.length;
    if (n === 0) return { distance: m, sub: 0, del: 0, ins: m, refLen: 0, hypLen: m };
    if (m === 0) return { distance: n, sub: 0, del: n, ins: 0, refLen: n, hypLen: 0 };
    // メモリ節約しつつ操作種別を復元するため Uint16Array/Int32Array を使う
    const cols = m + 1;
    const dp = new Int32Array((n + 1) * cols);
    for (let i = 0; i <= n; i++) dp[i * cols] = i;
    for (let j = 0; j <= m; j++) dp[j] = j;
    for (let i = 1; i <= n; i++) {
        const row = i * cols;
        const prev = (i - 1) * cols;
        for (let j = 1; j <= m; j++) {
            const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
            const dSub = dp[prev + j - 1] + cost;
            const dDel = dp[prev + j] + 1;
            const dIns = dp[row + j - 1] + 1;
            dp[row + j] = dSub <= dDel && dSub <= dIns ? dSub : (dDel <= dIns ? dDel : dIns);
        }
    }
    let i = n, j = m, sub = 0, del = 0, ins = 0;
    while (i > 0 || j > 0) {
        if (i > 0 && j > 0) {
            const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
            if (dp[i * cols + j] === dp[(i - 1) * cols + (j - 1)] + cost) {
                if (cost) sub++;
                i--; j--;
                continue;
            }
        }
        if (i > 0 && dp[i * cols + j] === dp[(i - 1) * cols + j] + 1) {
            del++; i--;
        } else {
            ins++; j--;
        }
    }
    return { distance: dp[n * cols + m], sub, del, ins, refLen: n, hypLen: m };
}

/**
 * 文字列内の重複（同一チャンクまたは4文字以上の語句の不自然な反復）を検出する。
 * 期待テキスト側にも存在する正当な繰り返しは除外し、余剰重複だけを数える。
 */
export function computeDuplicationRate(refUnits, hypUnits) {
    const refCounts = new Map();
    for (const u of refUnits) {
        const k = compactReadableChars(u);
        if (k.length >= 2) refCounts.set(k, (refCounts.get(k) || 0) + 1);
    }
    const hypCounts = new Map();
    let extraDupChars = 0;
    let totalHypChars = 0;
    for (const u of hypUnits) {
        const k = compactReadableChars(u);
        totalHypChars += k.length;
        if (k.length >= 2) {
            const c = (hypCounts.get(k) || 0) + 1;
            hypCounts.set(k, c);
            // 2回目以降の出現であり、かつ正解での正当な出現回数を超えた分だけを重複とみなす
            if (c >= 2 && c > (refCounts.get(k) || 0)) extraDupChars += k.length;
        }
    }
    // チャンク内の局所反復（4文字以上のn-gramが直後に重複）も検査
    const hypAll = compactReadableChars(hypUnits.join(""));
    const refAll = compactReadableChars(refUnits.join(""));
    const matchRepeat = (str) => {
        const m = str.match(/(.{4,20})\1/gu);
        return m ? m.reduce((s, x) => s + x.length / 2, 0) : 0;
    };
    const inlineExtra = Math.max(0, matchRepeat(hypAll) - matchRepeat(refAll));
    const dupChars = Math.min(totalHypChars, extraDupChars + inlineExtra);
    return {
        dupChars,
        duplicationRate: totalHypChars > 0 ? dupChars / totalHypChars : 0
    };
}

/**
 * 範囲外混入率を計算する。
 * forbiddenTexts（選択範囲外テキスト・alt/aria-hidden等）が hyp に含まれた文字数と、
 * 正解に存在しない余剰挿入文字の双方から算出する。
 */
export function computeContamination(hypText, forbiddenTexts = [], refText = "") {
    const hypCompact = compactReadableChars(hypText);
    const refCompact = compactReadableChars(refText);
    if (!hypCompact.length) return { contaminatedChars: 0, contaminationRate: 0, matchedForbidden: [] };
    let contaminatedChars = 0;
    const matchedForbidden = [];
    for (const f of forbiddenTexts) {
        const fk = compactReadableChars(f);
        if (fk.length < 3 || refCompact.includes(fk)) continue;
        if (hypCompact.includes(fk)) {
            contaminatedChars += fk.length;
            matchedForbidden.push(f);
        }
    }
    return {
        contaminatedChars: Math.min(hypCompact.length, contaminatedChars),
        contaminationRate: Math.min(1, contaminatedChars / hypCompact.length),
        matchedForbidden
    };
}

/**
 * 期待ユニット列と実際出力ユニット列から、読み順（Kendall's τ 相当）と
 * 構造的区切り（異項目連結・文中不自然停止・列混線）を評価する。
 */
export function evaluateOrderAndBoundaries(expectedUnits, actualChunks, options = {}) {
    const expClean = expectedUnits.map(compactReadableChars).filter(Boolean);
    const actClean = actualChunks.map(compactReadableChars).filter(Boolean);
    const actFull = actClean.join("");

    // 各期待ユニットの実際出力内での出現位置を特定（部分一致フォールバック付き）
    const positions = [];
    const chunkIndexOfUnit = [];
    let searchFrom = 0;
    for (const unit of expClean) {
        let pos = actFull.indexOf(unit, searchFrom);
        if (pos < 0) pos = actFull.indexOf(unit);
        if (pos < 0 && unit.length >= 6) {
            const head = unit.slice(0, Math.min(8, Math.floor(unit.length * 0.6)));
            pos = actFull.indexOf(head);
        }
        positions.push(pos);
        if (pos >= 0) {
            searchFrom = Math.max(searchFrom, pos + Math.min(unit.length, 4));
            // どのチャンクに属するか
            let acc = 0, ci = -1;
            for (let c = 0; c < actClean.length; c++) {
                const start = acc;
                const end = acc + actClean[c].length;
                if (pos >= start && pos < end) { ci = c; break; }
                acc = end;
            }
            chunkIndexOfUnit.push(ci);
        } else {
            chunkIndexOfUnit.push(-1);
        }
    }

    // 見つかったユニット同士のペアで順序の一致（Kendall's τ）を算出
    const found = positions.map((p, i) => ({ i, p })).filter(x => x.p >= 0);
    let concordant = 0, discordant = 0;
    for (let a = 0; a < found.length; a++) {
        for (let b = a + 1; b < found.length; b++) {
            if (found[a].p <= found[b].p) concordant++;
            else discordant++;
        }
    }
    const pairs = concordant + discordant;
    const orderAccuracy = pairs > 0 ? concordant / pairs : (found.length === expClean.length ? 1 : 0);
    const kendallTau = pairs > 0 ? (concordant - discordant) / pairs : (found.length === expClean.length ? 1 : 0);

    // 区切り評価：隣接する期待ユニット間が別チャンク（または明示的な句読点/間）に分かれているか
    let mergedItems = 0;
    let separatedItems = 0;
    let expectedBoundaries = 0;
    for (let i = 0; i < expClean.length - 1; i++) {
        const cA = chunkIndexOfUnit[i];
        const cB = chunkIndexOfUnit[i + 1];
        if (cA < 0 || cB < 0) continue;
        expectedBoundaries++;
        if (cA === cB) {
            // 同じチャンク内でも、ユニットA末尾とユニットB先頭の間に句読点/読点があれば弱い区切りとみなす
            const rawChunk = actualChunks[cA] || "";
            const normChunk = normalizeForTextEval(rawChunk);
            const uA = expectedUnits[i];
            const uB = expectedUnits[i + 1];
            const idxA = normChunk.indexOf(normalizeForTextEval(uA).slice(-Math.min(6, uA.length)));
            const idxB = idxA >= 0 ? normChunk.indexOf(normalizeForTextEval(uB).slice(0, Math.min(6, uB.length)), idxA) : -1;
            const between = idxA >= 0 && idxB > idxA ? normChunk.slice(idxA, idxB) : "";
            if (/[。．！？!?、，,\n]/.test(between)) separatedItems++;
            else mergedItems++;
        } else {
            separatedItems++;
        }
    }

    // 文中不自然停止：1つの期待ユニットが文末記号(。！？)でもない途中で複数チャンクへ分断された数
    // （長文のコスト上限分割や、セル内に複数文があって句点で自然に切れた場合は除外）
    let unnaturalStops = 0;
    for (let i = 0; i < expClean.length; i++) {
        const unit = expClean[i];
        if (unit.length < 4 || unit.length > 80) continue;
        const p = positions[i];
        if (p < 0) continue;
        const end = p + unit.length;
        let acc = 0;
        const spannedIndices = [];
        for (let c = 0; c < actClean.length; c++) {
            const cStart = acc, cEnd = acc + actClean[c].length;
            if (Math.min(end, cEnd) - Math.max(p, cStart) >= 2) spannedIndices.push(c);
            acc = cEnd;
        }
        for (let k = 0; k < spannedIndices.length - 1; k++) {
            const rawPrev = (actualChunks[spannedIndices[k]] || "").trim();
            if (!/[。．！？!?][」』）)]*$/.test(rawPrev)) unnaturalStops++;
        }
    }

    // 列混線：同一チャンク内に異なる列/カラムに属する複数項目が混在（options.columnIds 指定時）
    let crossColumnInterleaves = 0;
    if (Array.isArray(options.columnIds) && options.columnIds.length === expectedUnits.length) {
        const colsInChunk = new Map();
        for (let i = 0; i < expectedUnits.length; i++) {
            const ci = chunkIndexOfUnit[i];
            if (ci < 0) continue;
            if (!colsInChunk.has(ci)) colsInChunk.set(ci, new Set());
            colsInChunk.get(ci).add(options.columnIds[i]);
        }
        for (const set of colsInChunk.values()) {
            if (set.size > 1) crossColumnInterleaves++;
        }
    }

    const boundaryRecall = expectedBoundaries > 0 ? separatedItems / expectedBoundaries : 1;
    const totalActualBreaks = Math.max(0, actClean.length - 1);
    const boundaryPrecision = totalActualBreaks > 0
        ? Math.max(0, Math.min(1, (totalActualBreaks - unnaturalStops) / totalActualBreaks))
        : 1;
    const boundaryF1 = (boundaryPrecision + boundaryRecall) > 0
        ? (2 * boundaryPrecision * boundaryRecall) / (boundaryPrecision + boundaryRecall)
        : 0;

    return {
        foundUnits: found.length,
        totalExpectedUnits: expClean.length,
        unitRecall: expClean.length > 0 ? found.length / expClean.length : 1,
        orderAccuracy,
        kendallTau,
        inversions: discordant,
        expectedBoundaries,
        separatedItems,
        mergedItems,
        unnaturalStops,
        crossColumnInterleaves,
        boundaryPrecision,
        boundaryRecall,
        boundaryF1
    };
}

/**
 * 16bit PCM WAV バッファから冒頭・末尾の無音時間（ms）と発話区間長を計測する（10ms窓・-45dBFS基準）。
 */
export function measureWavSilence(wavBuffer, thresholdDb = -45, windowMs = 10) {
    const view = new DataView(wavBuffer.buffer, wavBuffer.byteOffset, wavBuffer.byteLength);
    if (wavBuffer.byteLength < 44) return null;
    const sampleRate = view.getUint32(24, true);
    const channels = view.getUint16(22, true);
    const bitsPerSample = view.getUint16(34, true);
    if (bitsPerSample !== 16 || !sampleRate || !channels) return null;
    // data チャンク探索
    let offset = 12;
    let dataStart = 44, dataSize = wavBuffer.byteLength - 44;
    while (offset + 8 <= wavBuffer.byteLength) {
        const id = String.fromCharCode(
            wavBuffer[offset], wavBuffer[offset + 1], wavBuffer[offset + 2], wavBuffer[offset + 3]);
        const size = view.getUint32(offset + 4, true);
        if (id === "data") { dataStart = offset + 8; dataSize = Math.min(size, wavBuffer.byteLength - dataStart); break; }
        offset += 8 + size;
    }
    const frameBytes = channels * 2;
    const totalFrames = Math.floor(dataSize / frameBytes);
    const winFrames = Math.max(1, Math.round(sampleRate * windowMs / 1000));
    const thresholdLin = Math.pow(10, thresholdDb / 20);
    const numWindows = Math.floor(totalFrames / winFrames);
    let firstVoice = -1, lastVoice = -1;
    for (let w = 0; w < numWindows; w++) {
        let sumSq = 0;
        const base = dataStart + w * winFrames * frameBytes;
        for (let f = 0; f < winFrames; f++) {
            const s = view.getInt16(base + f * frameBytes, true) / 32768;
            sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / winFrames);
        if (rms > thresholdLin) {
            if (firstVoice < 0) firstVoice = w;
            lastVoice = w;
        }
    }
    const durationMs = (totalFrames / sampleRate) * 1000;
    if (firstVoice < 0) {
        return { sampleRate, durationMs, leadSilenceMs: durationMs, trailSilenceMs: durationMs, voicedMs: 0 };
    }
    const leadSilenceMs = firstVoice * windowMs;
    const trailSilenceMs = Math.max(0, (numWindows - 1 - lastVoice) * windowMs);
    return {
        sampleRate,
        durationMs: Math.round(durationMs),
        leadSilenceMs: Math.round(leadSilenceMs),
        trailSilenceMs: Math.round(trailSilenceMs),
        voicedMs: Math.round(Math.max(0, durationMs - leadSilenceMs - trailSilenceMs))
    };
}

/**
 * 連続再生されるWAV列の境界無音（前の末尾無音 + 次の冒頭無音）の配列を計算する。
 */
export function measureBoundaryGapsMs(wavMetricsList) {
    const gaps = [];
    for (let i = 0; i < wavMetricsList.length - 1; i++) {
        const a = wavMetricsList[i];
        const b = wavMetricsList[i + 1];
        if (!a || !b) continue;
        gaps.push(a.trailSilenceMs + b.leadSilenceMs);
    }
    return gaps;
}

/**
 * 1ケースの総合スコアを計算する（複数の許容読み順に対応し、最良の一致を採用）。
 */
export function evaluateCase({ expectedVariants, actualChunks, forbiddenTexts = [], columnIds = null, wavMetrics = [], actualMora = "", expectedMora = "" }) {
    const variants = Array.isArray(expectedVariants[0]) ? expectedVariants : [expectedVariants];
    let best = null;
    for (const refUnits of variants) {
        const refChars = [...compactReadableChars(refUnits.join("\n"))];
        const hypChars = [...compactReadableChars(actualChunks.join("\n"))];
        const ops = editOperations(refChars, hypChars);
        const cer = ops.refLen > 0 ? ops.distance / ops.refLen : (ops.hypLen > 0 ? 1 : 0);
        const omissionRate = ops.refLen > 0 ? ops.del / ops.refLen : 0;
        const insertionRate = ops.refLen > 0 ? ops.ins / ops.refLen : 0;
        const dup = computeDuplicationRate(refUnits, actualChunks);
        const contam = computeContamination(actualChunks.join("\n"), forbiddenTexts, refUnits.join("\n"));
        const struct = evaluateOrderAndBoundaries(refUnits, actualChunks, { columnIds });
        const score = {
            cer,
            omissionRate,
            insertionRate,
            duplicationRate: dup.duplicationRate,
            contaminationRate: contam.contaminationRate,
            matchedForbidden: contam.matchedForbidden,
            ops,
            ...struct
        };
        if (!best || score.cer < best.cer || (score.cer === best.cer && score.orderAccuracy > best.orderAccuracy)) {
            best = score;
        }
    }
    const gapsMs = measureBoundaryGapsMs(wavMetrics);
    let moraErrorRate = null;
    if (expectedMora && actualMora) {
        const mOps = editOperations([...expectedMora], [...actualMora]);
        moraErrorRate = mOps.refLen > 0 ? mOps.distance / mOps.refLen : 0;
    }
    return {
        ...best,
        boundaryGapsMs: gapsMs,
        minGapMs: gapsMs.length ? Math.min(...gapsMs) : null,
        maxGapMs: gapsMs.length ? Math.max(...gapsMs) : null,
        moraErrorRate
    };
}
