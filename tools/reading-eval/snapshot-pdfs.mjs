// 一般公開 PDF をローカルキャッシュへ保存し、実 Chrome の PDF ビューアで開いた状態の
// 画面キャプチャ PNG を取得する（第三者 PDF はリポジトリ外のキャッシュにのみ保存）。
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromeExecutable, chromium } from "./deps.mjs";

const rawOutDir = process.argv[2] || process.env.READING_EVAL_CACHE;
if (!rawOutDir) {
    console.error("Usage: node tools/reading-eval/snapshot-pdfs.mjs <outDir> (or set READING_EVAL_CACHE)");
    process.exit(1);
}
const outDir = resolve(rawOutDir);
const pdfRoot = resolve(outDir, "pdfs");
mkdirSync(pdfRoot, { recursive: true });

const PDF_TARGETS = [
    // dev 用 PDF（官公庁・研究機関・統計）
    { id: "pdf-jma-leaflet", field: "PDF文書", domain: "jma.go.jp", split: "dev",
      url: "https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/pdf/info2026_leaflet.pdf",
      note: "気象庁防災気象情報リーフレット（図解・表・カラー帯）" },
    { id: "pdf-nta-kiso-qa", field: "PDF文書", domain: "nta.go.jp", split: "dev",
      url: "https://www.nta.go.jp/users/gensen/2026kiso/pdf/0026005-024.pdf",
      note: "国税庁 基礎控除Q&A（箇条書き・表・注釈）" },
    { id: "pdf-ipa-incident", field: "PDF文書", domain: "ipa.go.jp", split: "dev",
      url: "https://www.ipa.go.jp/security/guide/sme/ug65p90000019cbk-att/sme_guideline_v4.0_app_8.pdf",
      note: "IPA セキュリティインシデント対応の手引き（フローチャート・表・複数カラム）" },
    { id: "pdf-ipa-katsuyou", field: "PDF文書", domain: "ipa.go.jp", split: "dev",
      url: "https://www.ipa.go.jp/security/10threats/eid2eo0000005231-att/katsuyouhou_2025_soshiki.pdf",
      note: "IPA 10大脅威活用法（図表・チェックリスト）" },
    // holdout 用 PDF（消費者庁：dev とは別ドメイン）
    { id: "pdf-caa-food-gaiyo", field: "PDF文書", domain: "caa.go.jp", split: "holdout",
      url: "https://www.caa.go.jp/policies/policy/food_labeling/food_labeling_act/pdf/130621_gaiyo.pdf",
      note: "消費者庁 食品表示法概要（図解・比較表・箇条書き）" },
    { id: "pdf-caa-food-sinkyuu", field: "PDF文書", domain: "caa.go.jp", split: "holdout",
      url: "https://www.caa.go.jp/policies/policy/food_labeling/food_labeling_act/pdf/130628_sinkyuu.pdf",
      note: "消費者庁 新旧対照条文（2列対照表・縦横罫線）" }
];

const results = [];
for (const item of PDF_TARGETS) {
    try {
        const resp = await fetch(item.url, {
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
        });
        if (!resp.ok) {
            console.log(`[PDF NG ${resp.status}] ${item.id}`);
            continue;
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.subarray(0, 4).toString() !== "%PDF") {
            console.log(`[PDF NOT_PDF] ${item.id}`);
            continue;
        }
        const dir = resolve(pdfRoot, item.id);
        mkdirSync(dir, { recursive: true });
        const pdfPath = resolve(dir, "doc.pdf");
        writeFileSync(pdfPath, buf);
        const sha = createHash("sha256").update(buf).digest("hex").slice(0, 16);
        results.push({ ...item, pdfRel: `pdfs/${item.id}/doc.pdf`, bytes: buf.byteLength, sha });
        console.log(`[PDF OK] ${item.id} (${Math.round(buf.byteLength / 1024)} KB, sha=${sha})`);
    } catch (err) {
        console.log(`[PDF ERR] ${item.id}: ${err.message}`);
        if (!results.length && /fetch failed|ENOTFOUND/.test(err.message)) {
            process.exitCode = 2;
            break;
        }
    }
}

// 取得できた PDF を Chrome の PDF ビューアで開いて画面表示 PNG を撮影（目視確認＋capture.html検証用）
if (results.length) {
    const browser = await chromium.launch({ executablePath: chromeExecutable, headless: false, args: ["--window-size=1320,960"] });
    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
        for (const r of results) {
            const abs = resolve(outDir, r.pdfRel);
            await page.goto("file:///" + abs.replace(/\\/g, "/") + "#page=1&zoom=100", { waitUntil: "load", timeout: 20000 }).catch(() => {});
            await page.waitForTimeout(1800);
            const p1 = resolve(outDir, `pdfs/${r.id}/page1.png`);
            await page.screenshot({ path: p1 });
            r.page1PngRel = `pdfs/${r.id}/page1.png`;
            console.log(`[PDF SHOT] ${r.id} -> page1.png`);
        }
    } finally {
        await browser.close();
    }
}

writeFileSync(resolve(outDir, "pdfs-manifest.json"), JSON.stringify({ generatedAt: new Date().toISOString(), pdfs: results }, null, 2));
console.log(`Saved ${results.length} PDFs.`);
