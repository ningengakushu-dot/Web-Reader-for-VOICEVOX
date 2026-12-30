// 探索で選定した一般公開Webページ（およびPDF）のオフライン再現スナップショット（MHTML / PDF）と、
// 認識実行前の多様な範囲選択切り出し画像PNG・独立参照用DOM/AX情報・範囲外テキストを取得する。
// 第三者コンテンツはすべて指定キャッシュディレクトリ（リポジトリ外）にのみ保存する。
//
// 使い方:
//   node tools/reading-eval/snapshot-pages.mjs --catalog <discovered.json> --out <cacheDir> [--only id1,id2] [--limit N]
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromeExecutable, chromium } from "./deps.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

const catalogPath = resolve(opt("--catalog"));
const outDir = resolve(opt("--out"));
const onlyIds = opt("--only")?.split(",").filter(Boolean) || null;
const limit = Number(opt("--limit", "0")) || 0;

const { existsSync, readFileSync } = await import("node:fs");
const resume = args.includes("--resume");
const discovered = JSON.parse(readFileSync(catalogPath, "utf8"));
let pages = (discovered.catalog || []).filter(p => p.ok);
if (onlyIds) pages = pages.filter(p => onlyIds.includes(p.id));
if (limit > 0) pages = pages.slice(0, limit);

const snapRoot = resolve(outDir, "snapshots");
mkdirSync(snapRoot, { recursive: true });

const manifestPath = resolve(outDir, "snapshots-manifest.json");
const existingManifest = resume && existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : { pages: [] };
const existingById = new Map((existingManifest.pages || []).map(p => [p.id, p]));
const manifest = [...existingById.values()];
if (resume) pages = pages.filter(p => !existingById.has(p.id));

const browser = await chromium.launch({
    executablePath: chromeExecutable,
    headless: true,
    args: ["--lang=ja-JP"]
});

try {
    const context = await browser.newContext({
        viewport: { width: 1280, height: 860 },
        locale: "ja-JP",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);

    let newSucceeded = 0;
    for (const item of pages) {
        const pageDir = resolve(snapRoot, item.id);
        mkdirSync(pageDir, { recursive: true });
        try {
            await page.goto(item.finalUrl || item.url, { waitUntil: "domcontentloaded", timeout: 25000 });
            await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
            await page.waitForTimeout(800);

            // 全画像をなるべくデコードさせるため、少しスクロールしてから先頭に戻す
            await page.evaluate(async () => {
                const imgs = [...document.querySelectorAll("img")];
                for (const img of imgs) img.loading = "eager";
                window.scrollTo(0, 600);
                await new Promise(r => setTimeout(r, 200));
                window.scrollTo(0, 0);
            });
            await page.waitForTimeout(400);

            // MHTML スナップショット保存（修正前後で完全同一DOM/画像を再現するため）
            const { data: mhtml } = await cdp.send("Page.captureSnapshot", { format: "mhtml" });
            const mhtmlPath = resolve(pageDir, "page.mhtml");
            writeFileSync(mhtmlPath, mhtml, "utf8");
            const mhtmlSha = createHash("sha256").update(mhtml).digest("hex").slice(0, 16);

            // ページ内の特徴的コンテンツ領域（表・画像・SVG・Canvas・見出し+本文・箇条書き・縦書き・複数カラム）を検出
            const regions = await page.evaluate(() => {
                const vw = window.innerWidth;
                const vh = window.innerHeight;
                const out = [];
                const seen = new Set();

                const pushRegion = (kind, el, scrollToTop = true) => {
                    const r = el.getBoundingClientRect();
                    if (r.width < 80 || r.height < 36) return;
                    const docTop = r.top + window.scrollY;
                    const docLeft = r.left + window.scrollX;
                    const key = `${kind}:${Math.round(docLeft / 20)}:${Math.round(docTop / 20)}`;
                    if (seen.has(key)) return;
                    seen.add(key);

                    // 独立した参照用テキスト（DOM要素構造ベース。正解レビューの補助用）
                    const refText = (el.innerText || el.textContent || "").trim().slice(0, 2000);
                    // 構造情報
                    const isTable = el.tagName === "TABLE";
                    const rows = isTable ? [...el.querySelectorAll("tr")].slice(0, 20).map(tr =>
                        [...tr.querySelectorAll("th,td")].map(c => ({
                            text: (c.innerText || "").trim(),
                            colSpan: c.colSpan || 1,
                            rowSpan: c.rowSpan || 1
                        }))
                    ) : null;
                    const svgTexts = el.tagName === "SVG" || el.querySelector?.("svg")
                        ? [...(el.tagName === "SVG" ? [el] : el.querySelectorAll("svg"))].flatMap(s =>
                            [...s.querySelectorAll("text")].map(t => {
                                const tr = t.getBoundingClientRect();
                                return { text: (t.textContent || "").trim(), x: Math.round(tr.left), y: Math.round(tr.top) };
                            }).filter(t => t.text)
                        ) : null;

                    out.push({
                        kind,
                        tag: el.tagName,
                        docX: Math.max(0, Math.round(docLeft)),
                        docY: Math.max(0, Math.round(docTop)),
                        width: Math.min(vw - 20, Math.round(r.width)),
                        height: Math.min(vh - 80, Math.round(r.height)),
                        fullHeight: Math.round(r.height),
                        alt: el.tagName === "IMG" ? (el.alt || "") : "",
                        refText,
                        rows,
                        svgTexts: svgTexts?.length ? svgTexts : null,
                        scrollY: scrollToTop ? Math.max(0, Math.round(docTop - 60)) : 0
                    });
                };

                // 1. 表（結合セル優先、次に通常表）
                const tables = [...document.querySelectorAll("table")].filter(t => {
                    const r = t.getBoundingClientRect();
                    return r.width >= 200 && r.height >= 60 && t.querySelectorAll("td,th").length >= 4;
                });
                tables.sort((a, b) => {
                    const ma = [...a.querySelectorAll("td,th")].some(c => c.colSpan > 1 || c.rowSpan > 1) ? 1 : 0;
                    const mb = [...b.querySelectorAll("td,th")].some(c => c.colSpan > 1 || c.rowSpan > 1) ? 1 : 0;
                    return mb - ma;
                });
                for (const t of tables.slice(0, 2)) pushRegion("table", t);

                // 2. インライン SVG（テキスト入りを優先）
                const svgs = [...document.querySelectorAll("svg")].filter(s => {
                    const r = s.getBoundingClientRect();
                    return r.width >= 140 && r.height >= 80;
                }).sort((a, b) => b.querySelectorAll("text,tspan").length - a.querySelectorAll("text,tspan").length);
                for (const s of svgs.slice(0, 2)) pushRegion("svg", s);

                // 3. Canvas（グラフ等）
                for (const c of [...document.querySelectorAll("canvas")].filter(c => {
                    const r = c.getBoundingClientRect();
                    return r.width >= 160 && r.height >= 100;
                }).slice(0, 2)) pushRegion("canvas", c);

                // 4. 大きめの画像（図表・グラフ・フローチャート候補）
                const imgs = [...document.querySelectorAll("img")].filter(img => {
                    const r = img.getBoundingClientRect();
                    return r.width >= 240 && r.height >= 120 && img.naturalWidth >= 200;
                });
                for (const img of imgs.slice(0, 2)) pushRegion("image", img);

                // 5. 見出し＋本文・箇条書き・ルビ・縦書きコンテナ
                const mains = [...document.querySelectorAll("main, article, #mw-content-text, .main_text, section, div")]
                    .filter(el => {
                        const r = el.getBoundingClientRect();
                        const t = (el.innerText || "").trim();
                        return r.width >= 300 && r.height >= 120 && t.length >= 120 && t.length <= 20000;
                    });
                if (mains[0]) pushRegion("article-lead", mains[0]);

                // 6. 箇条書き (ul/ol)
                const lists = [...document.querySelectorAll("main ul, main ol, article ul, article ol, #mw-content-text ul, ul, ol")]
                    .filter(el => {
                        const r = el.getBoundingClientRect();
                        return r.width >= 200 && r.height >= 60 && r.height <= 600 && el.querySelectorAll("li").length >= 3
                            && (el.innerText || "").trim().length >= 30;
                    });
                if (lists[0]) pushRegion("list", lists[0]);

                // 7. 縦書き要素
                for (const el of document.querySelectorAll("body, main, article, section, div")) {
                    if (getComputedStyle(el).writingMode?.startsWith("vertical")) {
                        pushRegion("vertical", el);
                        break;
                    }
                }

                return out;
            });

            // 各候補領域についてスクロールし、認識前の純粋な視覚切り出し PNG を保存する
            const capturedRegions = [];
            for (let idx = 0; idx < regions.length; idx++) {
                const reg = regions[idx];
                await page.evaluate(y => window.scrollTo(0, y), reg.scrollY);
                await page.waitForTimeout(200);
                const actualScroll = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
                const vx = Math.max(0, Math.min(1260, reg.docX - actualScroll.x));
                const vy = Math.max(0, Math.min(820, reg.docY - actualScroll.y));
                const vw = Math.max(20, Math.min(1280 - vx, reg.width));
                const vh = Math.max(20, Math.min(860 - vy, reg.height));
                const pngRel = `snapshots/${item.id}/region-${idx}-${reg.kind}.png`;
                const pngAbs = resolve(outDir, pngRel);
                try {
                    await page.screenshot({ path: pngAbs, clip: { x: vx, y: vy, width: vw, height: vh } });
                    capturedRegions.push({
                        regionIndex: idx,
                        kind: reg.kind,
                        tag: reg.tag,
                        scrollY: actualScroll.y,
                        rect: { x: Math.round(vx), y: Math.round(vy), width: Math.round(vw), height: Math.round(vh) },
                        fullHeight: reg.fullHeight,
                        alt: reg.alt,
                        refText: reg.refText,
                        rows: reg.rows,
                        svgTexts: reg.svgTexts,
                        pngRel
                    });
                } catch {}
            }

            manifest.push({
                id: item.id,
                field: item.field,
                domain: item.domain,
                split: item.split,
                url: item.finalUrl || item.url,
                title: item.title,
                mhtmlRel: `snapshots/${item.id}/page.mhtml`,
                mhtmlSha,
                regions: capturedRegions
            });
            newSucceeded++;
            console.log(`[SNAP OK] ${item.id}: mhtml=${mhtmlSha} regions=${capturedRegions.length} (${capturedRegions.map(r => r.kind).join(",")})`);
        } catch (err) {
            const firstLine = err.message.split("\n")[0];
            console.log(`[SNAP ERR] ${item.id}: ${firstLine}`);
            if (!newSucceeded && /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE/.test(firstLine)) {
                console.error("Network unreachable; aborting snapshot.");
                process.exitCode = 2;
                break;
            }
        }
    }
} finally {
    await browser.close();
}

writeFileSync(manifestPath, JSON.stringify({ generatedAt: new Date().toISOString(), snapshotRoot: outDir, pages: manifest }, null, 2));
console.log(`\nSnapshot manifest saved: ${manifest.length} pages -> ${manifestPath}`);
