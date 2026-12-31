// 修正前後の評価結果 JSON を同一ケースID・同一入力画像ハッシュで定量比較するツール。
// 平均値・中央値・P95・最悪ケース・コンテンツ種別別・評価軸（汎用性 vs 選択安定性）・
// split（dev vs holdout）別・改善/悪化事例を出力する。
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [beforePath, afterPath, outMdPath] = process.argv.slice(2);
if (!beforePath || !afterPath) {
    console.error("Usage: node compare-eval.mjs <before.json> <after.json> [report.md]");
    process.exit(1);
}

const before = JSON.parse(readFileSync(resolve(beforePath), "utf8"));
const after = JSON.parse(readFileSync(resolve(afterPath), "utf8"));

const beforeMap = new Map(before.results.map(r => [r.id, r]));
const pairs = [];
let hashMismatch = 0;
for (const a of after.results) {
    const b = beforeMap.get(a.id);
    if (!b) continue;
    if (a.cropSha256 && b.cropSha256 && a.cropSha256 !== b.cropSha256) hashMismatch++;
    pairs.push({ id: a.id, before: b, after: a });
}

const avg = (xs) => xs.length ? xs.reduce((p, c) => p + c, 0) / xs.length : null;
const pct = (xs, q) => {
    if (!xs.length) return null;
    const s = xs.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};
const fPct = (v) => v == null ? "-" : `${(v * 100).toFixed(2)}%`;
const fMs = (v) => v == null ? "-" : `${Math.round(v)}ms`;

function aggregate(list, side) {
    // 両側とも正常スコアを持つ同一母集団で集計し、新規失敗による見かけ上の平均改善を防ぐ
    const paired = list.filter(p => p.before.score && p.after.score && p.after.ambiguity === "clear");
    const items = paired.map(p => p[side]);
    return {
        n: items.length,
        cerMean: avg(items.map(r => r.score.cer)),
        cerMed: pct(items.map(r => r.score.cer), 0.5),
        cerP95: pct(items.map(r => r.score.cer), 0.95),
        cerMax: pct(items.map(r => r.score.cer), 1),
        omitMean: avg(items.map(r => r.score.omissionRate)),
        dupMean: avg(items.map(r => r.score.duplicationRate)),
        contamMean: avg(items.map(r => r.score.contaminationRate)),
        ordMean: avg(items.map(r => r.score.orderAccuracy)),
        brkF1: avg(items.map(r => r.score.boundaryF1)),
        merged: items.reduce((s, r) => s + r.score.mergedItems, 0),
        stops: items.reduce((s, r) => s + r.score.unnaturalStops, 0),
        interleave: items.reduce((s, r) => s + r.score.crossColumnInterleaves, 0),
        recMed: pct(items.map(r => r.recognitionMs).filter(Number.isFinite), 0.5),
        ttfaMed: pct(items.map(r => r.ttfaMs).filter(Number.isFinite), 0.5),
        moraMean: avg(items.map(r => r.score.moraErrorRate).filter(Number.isFinite))
    };
}

function sectionTable(title, grouped) {
    const lines = [`## ${title}`, "",
        "| グループ | 件数 | CER平均 (前→後) | CER最悪 (前→後) | 読み落とし (前→後) | 重複 (前→後) | 範囲外混入 (前→後) | 読み順 (前→後) | 区切りF1 (前→後) | 異項目連結 (前→後) | 認識中央値 (前→後) | TTFA中央値 (前→後) |",
        "|---|---:|---|---|---|---|---|---|---|---|---|---|"];
    for (const [label, list] of grouped) {
        const b = aggregate(list, "before");
        const a = aggregate(list, "after");
        lines.push(`| ${label} | ${a.n} | ${fPct(b.cerMean)} → ${fPct(a.cerMean)} | ${fPct(b.cerMax)} → ${fPct(a.cerMax)} | ${fPct(b.omitMean)} → ${fPct(a.omitMean)} | ${fPct(b.dupMean)} → ${fPct(a.dupMean)} | ${fPct(b.contamMean)} → ${fPct(a.contamMean)} | ${fPct(b.ordMean)} → ${fPct(a.ordMean)} | ${fPct(b.brkF1)} → ${fPct(a.brkF1)} | ${b.merged} → ${a.merged} | ${fMs(b.recMed)} → ${fMs(a.recMed)} | ${fMs(b.ttfaMed)} → ${fMs(a.ttfaMed)} |`);
    }
    lines.push("");
    return lines.join("\n");
}

const groupBy = (keyFn) => {
    const map = new Map();
    for (const p of pairs) {
        const k = keyFn(p.after);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(p);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], "ja"));
};

const improved = [];
const regressed = [];
const newlyFailed = [];
for (const p of pairs) {
    if (p.after.ambiguity !== "clear") continue;
    if (p.before.score && !p.after.score) {
        newlyFailed.push(p);
        regressed.push(p);
        continue;
    }
    if (!p.before.score || !p.after.score) continue;
    const dCer = p.after.score.cer - p.before.score.cer;
    const dBrk = p.after.score.boundaryF1 - p.before.score.boundaryF1;
    const dOrd = p.after.score.orderAccuracy - p.before.score.orderAccuracy;
    if (dCer < -0.005 || (Math.abs(dCer) <= 0.005 && (dBrk > 0.02 || dOrd > 0.02))) improved.push(p);
    else if (dCer > 0.005 || (Math.abs(dCer) <= 0.005 && (dBrk < -0.02 || dOrd < -0.02))) regressed.push(p);
}

const pairedClearCount = pairs.filter(p => p.before.score && p.after.score && p.after.ambiguity === "clear").length;
const md = [
    `# 修正前後 定量比較レポート`,
    "",
    `- 比較対象ケース数: ${pairs.length}（画像SHA-256不一致: ${hashMismatch}、新規失敗: ${newlyFailed.length}件）`,
    `- 改善: ${improved.length}件 / 悪化: ${regressed.length}件（うち新規失敗: ${newlyFailed.length}件） / 同等: ${pairedClearCount - improved.length - (regressed.length - newlyFailed.length)}件`,
    "",
    sectionTable("全体および評価軸・データ分割別", [
        ["全体", pairs],
        ...groupBy(r => `split:${r.split}`),
        ...groupBy(r => `axis:${r.evalAxis}`)
    ]),
    sectionTable("コンテンツ種別別", groupBy(r => r.category)),
    sectionTable("分野別", groupBy(r => r.field)),
    "## 悪化事例（要確認）",
    "",
    ...(regressed.length
        ? regressed.map(p => !p.after.score
            ? `- \`${p.id}\` (${p.after.category}): 新規失敗 (${p.after.error || "score missing"})`
            : `- \`${p.id}\` (${p.after.category}): CER ${fPct(p.before.score.cer)}→${fPct(p.after.score.cer)}, 順序 ${fPct(p.before.score.orderAccuracy)}→${fPct(p.after.score.orderAccuracy)}, 区切りF1 ${fPct(p.before.score.boundaryF1)}→${fPct(p.after.score.boundaryF1)}`)
        : ["- なし"]),
    ""
].join("\n");

console.log(md);
if (outMdPath) writeFileSync(resolve(outMdPath), md);
