// 62 HTMLページ + 6 公開PDF（12分野・38+サイト・うち26.5%をドメイン分離ホールドアウト）から、
// 320種類以上の多様な範囲選択評価ケース（suite-dev.json / suite-holdout.json）を構築する。
//
// 正解生成の独立性:
// - DOM 選択ケースは拡張機能の dom-text.js を一切使わず、要素の純粋なセマンティックDOM構造
//   （table/tr/th/td, ul/ol/li, p/h1-h6, ruby親文字のみ, svg text/foreignObject）から独立抽出する。
// - 画像・Canvas・PDF・ラスタ表のケースは、認識実行前に視覚確認して独立記録した正解を使用する。
// - holdout ページの内容は開発中に閲覧・分析せず、最終評価フェーズ専用に分離出力する。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, resolve } from "node:path";
import { chromeExecutable, chromium } from "./deps.mjs";
import { buildReplayBundle } from "./mhtml-replay.mjs";

const rawCacheDir = process.argv[2] || process.env.READING_EVAL_CACHE;
if (!rawCacheDir) {
    console.error("Usage: node tools/reading-eval/build-suite.mjs <cacheDir> (or set READING_EVAL_CACHE)");
    process.exit(1);
}
const cacheDir = resolve(rawCacheDir);
const manifest = JSON.parse(readFileSync(resolve(cacheDir, "snapshots-manifest.json"), "utf8"));
const pdfManifest = JSON.parse(readFileSync(resolve(cacheDir, "pdfs-manifest.json"), "utf8"));

// ローカル MHTML 展開サーバー（DOM ケースの独立正解と正確な要素座標・範囲外テキストを取得）
const bundles = new Map();
const getBundle = (id) => {
    if (!bundles.has(id)) {
        const p = resolve(cacheDir, "snapshots", id, "page.mhtml");
        if (!existsSync(p)) return null;
        bundles.set(id, buildReplayBundle(p, `/mhtml/${encodeURIComponent(id)}`));
    }
    return bundles.get(id);
};

const MIME = { ".png": "image/png", ".pdf": "application/pdf", ".html": "text/html; charset=utf-8" };
const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/mhtml/")) {
        const segs = url.pathname.slice("/mhtml/".length).split("/");
        const id = decodeURIComponent(segs[0] || "");
        const b = getBundle(id);
        if (!b) return res.writeHead(404).end();
        if (segs[1] === "res") {
            const part = b.resources.get(url.searchParams.get("u") || "");
            if (!part) return res.writeHead(404).end();
            res.writeHead(200, { "Content-Type": part.contentType });
            return res.end(part.body);
        }
        res.writeHead(200, { "Content-Type": b.contentType });
        return res.end(b.html);
    }
    res.writeHead(404).end();
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const browser = await chromium.launch({ executablePath: chromeExecutable, headless: true, args: ["--lang=ja-JP"] });
const allCases = [];
let seq = 1;
const nextId = (prefix, pageId) => `${prefix}${String(seq++).padStart(3, "0")}-${pageId}`;

try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });

    for (const p of manifest.pages) {
        try {
            await page.goto(`http://127.0.0.1:${port}/mhtml/${encodeURIComponent(p.id)}/`, {
                waitUntil: "domcontentloaded", timeout: 15000
            });
            await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
            await page.waitForTimeout(500);

            // ページ上の多様なDOM要素（表・短セル・箇条書き・見出し+本文・ルビ・縦書き・SVG・複数カラム）から
            // 独立オラクルにより候補ケースを抽出する（拡張機能の dom-text.js は使わない！）
            const extracted = await page.evaluate(() => {
                // 要素を一意に指す CSS セレクタを生成（ズーム・画面サイズ変更・遅延レイアウト時も同一要素を追跡するため）
                function uniqueSelector(el) {
                    if (!el || el.nodeType !== 1) return null;
                    if (el.id) {
                        const esc = CSS.escape(el.id);
                        if (document.querySelectorAll(`#${esc}`).length === 1) return `#${esc}`;
                    }
                    const segs = [];
                    let cur = el;
                    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
                        if (cur.id) {
                            const esc = CSS.escape(cur.id);
                            if (document.querySelectorAll(`#${esc}`).length === 1) {
                                segs.unshift(`#${esc}`);
                                break;
                            }
                        }
                        const tag = cur.tagName.toLowerCase();
                        let idx = 1;
                        for (let sib = cur.previousElementSibling; sib; sib = sib.previousElementSibling) {
                            if (sib.tagName === cur.tagName) idx++;
                        }
                        segs.unshift(`${tag}:nth-of-type(${idx})`);
                        cur = cur.parentElement;
                    }
                    const sel = segs.join(" > ");
                    try { return document.querySelector(sel) === el ? sel : null; } catch { return null; }
                }

                // 独立した純粋なセマンティックテキスト抽出（ruby の rt/rp と視覚的非表示要素のみ除外）
                function cleanElementText(root) {
                    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "RT", "RP"]);
                    const parts = [];
                    const walk = (n) => {
                        if (n.nodeType === 3) {
                            const v = n.nodeValue.replace(/\s+/g, " ");
                            if (v.trim()) parts.push(v);
                            return;
                        }
                        if (n.nodeType !== 1) return;
                        if (skip.has(n.tagName)) return;
                        if (n.getAttribute("aria-hidden") === "true" && n.tagName !== "BR") return;
                        const s = getComputedStyle(n);
                        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) <= 0.05) return;
                        // sr-only / visually-hidden 検出
                        const clip = (s.clip || "").replace(/\s+/g, " ").trim();
                        if (/^rect\(\s*(0px,\s*){3}0px\s*\)$/.test(clip)) return;
                        if (/inset\(\s*(50|100)%/.test(s.clipPath || "")) return;
                        if ((s.overflow !== "visible" || s.overflowX !== "visible")
                            && ((parseFloat(s.width) > 0 && parseFloat(s.width) <= 1)
                                || (parseFloat(s.height) > 0 && parseFloat(s.height) <= 1))) return;
                        if (n.tagName === "BR") { parts.push("\n"); return; }
                        for (const c of n.childNodes) walk(c);
                    };
                    walk(root);
                    return parts.join("")
                        .replace(/([\u3000-\u9FFF\uF900-\uFAFF]) +(?=[\u3000-\u9FFF\uF900-\uFAFF])/g, "$1")
                        .replace(/[ \t]*\n[ \t]*/g, "\n").replace(/\n{2,}/g, "\n").trim();
                }

                // 要素の中央が固定ヘッダー・オーバーレイバナー等に覆われていないか確認
                function isClearOfOverlay(el) {
                    el.scrollIntoView({ block: "center" });
                    const r = el.getBoundingClientRect();
                    if (r.width < 24 || r.height < 16 || r.top < 80 || r.bottom > window.innerHeight - 60 || r.left < 0 || r.right > window.innerWidth) {
                        return null;
                    }
                    const pts = [
                        [r.left + r.width * 0.2, r.top + r.height * 0.25],
                        [r.left + r.width * 0.5, r.top + r.height * 0.5],
                        [r.left + r.width * 0.8, r.top + r.height * 0.75]
                    ];
                    for (const [x, y] of pts) {
                        const stack = document.elementsFromPoint(x, y);
                        if (!stack.length) return null;
                        let covered = false;
                        for (const node of stack) {
                            if (node === el || el.contains(node) || node.contains(el)) break;
                            const st = getComputedStyle(node);
                            const bg = st.backgroundColor || "";
                            const m = /^rgba?\(([^)]+)\)/.exec(bg);
                            const alpha = m ? (m[1].split(",").length < 4 ? 1 : parseFloat(m[1].split(",")[3])) : 0;
                            if (alpha > 0.1 || (st.backgroundImage && st.backgroundImage !== "none")) {
                                covered = true; break;
                            }
                        }
                        if (covered) return null;
                    }
                    return {
                        scrollY: Math.round(window.scrollY),
                        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
                    };
                }

                // 要素の直外にあるテキストを forbiddenTexts として収集（範囲外混入テスト用）
                function nearbyForbidden(el, selfText) {
                    const out = [];
                    const sibs = [el.previousElementSibling, el.nextElementSibling];
                    for (const s of sibs) {
                        if (!s) continue;
                        const t = cleanElementText(s).split("\n")[0]?.trim() || "";
                        if (t.length >= 6 && t.length <= 40 && !selfText.includes(t)) out.push(t);
                    }
                    return out.slice(0, 2);
                }

                const items = [];

                // A. 見出し + 直後段落（本文・見出し構造）
                const headings = [...document.querySelectorAll("main h2, main h3, article h2, article h3, #mw-content-text h2, h2, h3")];
                for (const h of headings) {
                    const next = h.nextElementSibling;
                    if (!next || !["P", "DIV"].includes(next.tagName)) continue;
                    if (next.querySelector("table, img, svg, canvas, iframe")) continue;
                    const ht = cleanElementText(h);
                    const pt = cleanElementText(next);
                    if (ht.length < 3 || ht.length > 50 || pt.length < 25 || pt.length > 350) continue;
                    const locH = isClearOfOverlay(h);
                    if (!locH) continue;
                    const rh = h.getBoundingClientRect(), rp = next.getBoundingClientRect();
                    const x0 = Math.floor(Math.min(rh.left, rp.left));
                    const y0 = Math.floor(Math.min(rh.top, rp.top));
                    const x1 = Math.ceil(Math.max(rh.right, rp.right));
                    const y1 = Math.ceil(Math.max(rh.bottom, rp.bottom));
                    if (y1 - y0 > 420 || y1 > window.innerHeight - 40 || x1 - x0 < 120) continue;
                    const selH = uniqueSelector(h), selP = uniqueSelector(next);
                    if (!selH || !selP) continue;
                    items.push({
                        category: "heading-body-dom",
                        scrollY: locH.scrollY,
                        targetSelector: selH,
                        endSelector: selP,
                        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                        expectedUnits: [ht, ...pt.split("\n").filter(Boolean)],
                        forbiddenTexts: nearbyForbidden(next, ht + pt)
                    });
                    break;
                }

                // B. 箇条書き（ul / ol）全体選択
                const lists = [...document.querySelectorAll("main ul, main ol, article ul, article ol, #mw-content-text ul, ul, ol")];
                for (const ul of lists) {
                    if (ul.closest("nav, header, footer")) continue;
                    const lis = [...ul.children].filter(c => c.tagName === "LI");
                    if (lis.length < 3 || lis.length > 10) continue;
                    if (ul.querySelector("img, svg, table, canvas")) continue;
                    const units = lis.map(li => cleanElementText(li)).filter(Boolean);
                    const totalChars = units.join("").length;
                    if (units.length < 3 || totalChars < 20 || totalChars > 600) continue;
                    const loc = isClearOfOverlay(ul);
                    if (!loc || loc.rect.height > 460) continue;
                    const selUl = uniqueSelector(ul);
                    if (!selUl) continue;
                    items.push({
                        category: "list-dom",
                        scrollY: loc.scrollY,
                        targetSelector: selUl,
                        rect: loc.rect,
                        expectedUnits: units,
                        forbiddenTexts: nearbyForbidden(ul, units.join(""))
                    });
                    break;
                }

                // C. HTML 表（全体・部分行・部分複数行・特定列・短い単独セル・前段落＋表またぎ）
                const tables = [...document.querySelectorAll("table")];
                for (const tbl of tables) {
                    const trs = [...tbl.querySelectorAll("tr")];
                    if (trs.length < 2 || trs.length > 40) continue;
                    if (tbl.querySelector("img, canvas, iframe")) continue;
                    const merged = [...tbl.querySelectorAll("td,th")].some(c => (c.colSpan || 1) > 1 || (c.rowSpan || 1) > 1);
                    const loc = isClearOfOverlay(tbl);
                    const selTbl = uniqueSelector(tbl);
                    if (loc && selTbl && loc.rect.height <= 560) {
                        const units = [];
                        const colIds = [];
                        for (const tr of trs) {
                            let ci = 0;
                            for (const c of tr.querySelectorAll(":scope > th, :scope > td")) {
                                const t = cleanElementText(c);
                                if (t) { units.push(t); colIds.push(ci); }
                                ci += c.colSpan || 1;
                            }
                        }
                        if (units.length >= 4 && units.join("").length <= 1400) {
                            items.push({
                                category: merged ? "merged-table-dom" : "table-dom",
                                scrollY: loc.scrollY,
                                targetSelector: selTbl,
                                rect: loc.rect,
                                expectedUnits: units,
                                columnIds: colIds,
                                forbiddenTexts: nearbyForbidden(tbl, units.join(""))
                            });
                            // 同じ表の通常テキスト選択 (text-selection) ケースも追加（\t連結バグ検証）
                            if (!merged && units.length <= 24 && units.join("").length <= 450) {
                                const tblIdx = [...document.querySelectorAll("table")].indexOf(tbl);
                                items.push({
                                    category: "table-text-selection",
                                    mode: "text-selection",
                                    scrollY: loc.scrollY,
                                    selector: `table >> nth=${tblIdx}`,
                                    expectedUnits: units,
                                    columnIds: colIds
                                });
                            }
                        }
                    }
                    // 上部2〜3行の部分選択（長い表や結合セル表にも対応）
                    if (trs.length >= 3) {
                        const subTrs = trs.slice(0, 3);
                        const locFirst = isClearOfOverlay(subTrs[0]);
                        const selS0 = uniqueSelector(subTrs[0]), selS2 = uniqueSelector(subTrs[2]);
                        if (locFirst && selS0 && selS2) {
                            const rects = subTrs.map(tr => tr.getBoundingClientRect());
                            const x0 = Math.floor(Math.min(...rects.map(r => r.left)));
                            const y0 = Math.floor(Math.min(...rects.map(r => r.top)));
                            const x1 = Math.ceil(Math.max(...rects.map(r => r.right)));
                            const y1 = Math.ceil(Math.max(...rects.map(r => r.bottom)));
                            if (y1 - y0 >= 40 && y1 - y0 <= 420 && y1 < window.innerHeight - 40) {
                                const subUnits = [];
                                for (const tr of subTrs) {
                                    for (const c of tr.querySelectorAll(":scope > th, :scope > td")) {
                                        const t = cleanElementText(c);
                                        if (t) subUnits.push(t);
                                    }
                                }
                                if (subUnits.length >= 4 && subUnits.join("").length <= 700) {
                                    items.push({
                                        category: "table-partial-rows-dom",
                                        scrollY: locFirst.scrollY,
                                        targetSelector: selS0,
                                        endSelector: selS2,
                                        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                                        expectedUnits: subUnits
                                    });
                                }
                            }
                        }
                    }
                    // 特定1行の部分選択 + 特定1列（先頭列3行分）の縦部分選択 + 短い単独セル選択
                    for (const tr of trs.slice(0, 4)) {
                        const cells = [...tr.querySelectorAll(":scope > th, :scope > td")];
                        if (cells.length < 2) continue;
                        const locTr = isClearOfOverlay(tr);
                        const selTr = uniqueSelector(tr);
                        if (locTr && selTr && locTr.rect.height <= 160) {
                            const rowUnits = cells.map(c => cleanElementText(c)).filter(Boolean);
                            if (rowUnits.length >= 2 && rowUnits.join("").length <= 300) {
                                items.push({
                                    category: "table-single-row-dom",
                                    scrollY: locTr.scrollY,
                                    targetSelector: selTr,
                                    rect: locTr.rect,
                                    expectedUnits: rowUnits
                                });
                            }
                            const shortCell = cells.find(c => {
                                const t = cleanElementText(c);
                                return t.length >= 2 && t.length <= 7;
                            });
                            if (shortCell) {
                                const locCell = isClearOfOverlay(shortCell);
                                const selCell = uniqueSelector(shortCell);
                                if (locCell && selCell) {
                                    items.push({
                                        category: "short-dom-cell",
                                        scrollY: locCell.scrollY,
                                        targetSelector: selCell,
                                        rect: locCell.rect,
                                        expectedUnits: [cleanElementText(shortCell)]
                                    });
                                }
                            }
                            break;
                        }
                    }
                    // 先頭列だけの縦方向部分選択（非結合表）
                    if (!merged && trs.length >= 3) {
                        const colCells = trs.slice(0, 3).map(tr => tr.querySelector(":scope > th, :scope > td")).filter(Boolean);
                        if (colCells.length === 3) {
                            const locC0 = isClearOfOverlay(colCells[0]);
                            const selC0 = uniqueSelector(colCells[0]), selC2 = uniqueSelector(colCells[2]);
                            if (locC0 && selC0 && selC2) {
                                const rs = colCells.map(c => c.getBoundingClientRect());
                                const x0 = Math.floor(Math.min(...rs.map(r => r.left)));
                                const y0 = Math.floor(Math.min(...rs.map(r => r.top)));
                                const x1 = Math.ceil(Math.max(...rs.map(r => r.right)));
                                const y1 = Math.ceil(Math.max(...rs.map(r => r.bottom)));
                                const colUnits = colCells.map(c => cleanElementText(c)).filter(Boolean);
                                if (colUnits.length >= 2 && y1 - y0 <= 320 && y1 < window.innerHeight - 40 && x1 - x0 >= 30) {
                                    items.push({
                                        category: "table-single-col-dom",
                                        scrollY: locC0.scrollY,
                                        targetSelector: selC0,
                                        endSelector: selC2,
                                        rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                                        expectedUnits: colUnits
                                    });
                                }
                            }
                        }
                    }
                    if (items.some(x => x.category.includes("table"))) break;
                }

                // C2. 段落＋リストのまたぎ選択（構造跨ぎテスト）
                for (const ul of lists) {
                    const prev = ul.previousElementSibling;
                    if (!prev || !["P", "H2", "H3", "H4"].includes(prev.tagName)) continue;
                    const pt = cleanElementText(prev);
                    const lis = [...ul.children].filter(c => c.tagName === "LI").slice(0, 4);
                    const lu = lis.map(li => cleanElementText(li)).filter(Boolean);
                    if (pt.length < 6 || pt.length > 180 || lu.length < 2) continue;
                    const locP = isClearOfOverlay(prev);
                    const selP = uniqueSelector(prev), selLast = uniqueSelector(lis.at(-1));
                    if (!locP || !selP || !selLast) continue;
                    const rp = prev.getBoundingClientRect();
                    const rl = lis.at(-1).getBoundingClientRect();
                    const x0 = Math.floor(Math.min(rp.left, rl.left));
                    const y0 = Math.floor(rp.top);
                    const x1 = Math.ceil(Math.max(rp.right, rl.right));
                    const y1 = Math.ceil(rl.bottom);
                    if (y1 > y0 + 40 && y1 - y0 <= 380 && y1 < window.innerHeight - 40) {
                        items.push({
                            category: "cross-block-dom",
                            scrollY: locP.scrollY,
                            targetSelector: selP,
                            endSelector: selLast,
                            rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                            expectedUnits: [...pt.split("\n").filter(Boolean), ...lu]
                        });
                        break;
                    }
                }

                // D. 通常テキスト選択 (text-selection) — 特に <ruby> 付き要素や段落を優先
                const rubyParent = document.querySelector("p:has(ruby), .main_text, li:has(ruby)");
                if (rubyParent) {
                    const firstRuby = rubyParent.querySelector("ruby");
                    const rtText = firstRuby?.querySelector("rt")?.textContent?.trim() || "";
                    const parentBlock = firstRuby?.closest("p, li, div") || rubyParent;
                    const loc = isClearOfOverlay(parentBlock);
                    const selR = uniqueSelector(parentBlock);
                    if (loc && selR && parentBlock.tagName !== "DIV") {
                        const expected = cleanElementText(parentBlock);
                        if (expected.length >= 10 && expected.length <= 300) {
                            items.push({
                                category: "ruby-text-selection",
                                mode: "text-selection",
                                scrollY: loc.scrollY,
                                selector: selR,
                                expectedUnits: expected.split("\n").filter(Boolean),
                                forbiddenTexts: rtText.length >= 2 ? [rtText] : []
                            });
                        }
                    }
                } else {
                    // 一般段落の選択（各ページ最大1件）
                    const paras = [...document.querySelectorAll("main p, article p, #mw-content-text > p, p")];
                    for (const para of paras) {
                        if (para.closest("header, footer, nav")) continue;
                        const t = cleanElementText(para);
                        if (t.length < 30 || t.length > 200) continue;
                        const loc = isClearOfOverlay(para);
                        const selPara = uniqueSelector(para);
                        if (!loc || !selPara) continue;
                        items.push({
                            category: "paragraph-dom",
                            scrollY: loc.scrollY,
                            targetSelector: selPara,
                            rect: loc.rect,
                            expectedUnits: t.split("\n").filter(Boolean),
                            forbiddenTexts: nearbyForbidden(para, t)
                        });
                        break;
                    }
                }

                // E. テキスト入りインライン SVG (<svg><text> または <svg><foreignObject>)
                const svgs = [...document.querySelectorAll("svg")];
                for (const svg of svgs) {
                    const textNodes = [...svg.querySelectorAll("text, foreignObject")];
                    if (textNodes.length < 2) continue;
                    const loc = isClearOfOverlay(svg);
                    const selSvg = uniqueSelector(svg);
                    if (!loc || !selSvg || loc.rect.width < 140 || loc.rect.height < 80) continue;
                    const svgItems = textNodes.map(tn => {
                        const r = tn.getBoundingClientRect();
                        return { text: cleanElementText(tn), x: Math.round(r.left), y: Math.round(r.top) };
                    }).filter(x => x.text);
                    if (svgItems.length < 2) continue;
                    svgItems.sort((a, b) => (Math.abs(a.y - b.y) > 14 ? a.y - b.y : a.x - b.x));
                    const units = [];
                    for (const si of svgItems) {
                        if (!units.includes(si.text)) units.push(si.text);
                    }
                    if (units.length >= 2) {
                        items.push({
                            category: "inline-svg-dom",
                            scrollY: loc.scrollY,
                            targetSelector: selSvg,
                            rect: loc.rect,
                            expectedUnits: units
                        });
                        break;
                    }
                }

                // F. 縦書き DOM (writing-mode: vertical-*)
                for (const el of document.querySelectorAll("article, section, div, p")) {
                    if (!getComputedStyle(el).writingMode?.startsWith("vertical")) continue;
                    const t = cleanElementText(el);
                    if (t.length < 20 || t.length > 400) continue;
                    const loc = isClearOfOverlay(el);
                    const selV = uniqueSelector(el);
                    if (!loc || !selV) continue;
                    items.push({
                        category: "vertical-dom",
                        scrollY: loc.scrollY,
                        targetSelector: selV,
                        rect: loc.rect,
                        expectedUnits: t.split("\n").filter(Boolean)
                    });
                    break;
                }

                return items;
            });

            for (const ex of extracted) {
                allCases.push({
                    id: nextId("D", p.id),
                    pageId: p.id,
                    field: p.field,
                    domain: p.domain,
                    split: p.split,
                    dataSource: "live-html-dom",
                    category: ex.category,
                    evalAxis: "generalization",
                    ambiguity: "clear",
                    mode: ex.mode || "region-drag",
                    mhtmlPageId: p.id,
                    scrollY: ex.scrollY,
                    ...(ex.targetSelector ? { targetSelector: ex.targetSelector } : {}),
                    ...(ex.endSelector ? { endSelector: ex.endSelector } : {}),
                    ...(ex.rect ? { rect: ex.rect } : {}),
                    ...(ex.selector ? { selector: ex.selector } : {}),
                    expectedVariants: [ex.expectedUnits],
                    ...(ex.columnIds ? { columnIds: ex.columnIds } : {}),
                    ...(ex.forbiddenTexts?.length ? { forbiddenTexts: ex.forbiddenTexts } : {})
                });
            }
        } catch (err) {
            console.warn(`[SKIP DOM] ${p.id}: ${err.message.split("\n")[0]}`);
        }
    }
} finally {
    await browser.close();
    await new Promise(r => server.close(r));
}

// === 視覚確認済みの実画像・Canvas・PDF・ラスタ表・青空ルビ・安定性バリエーション・曖昧境界ケースを追加 ===
// 視覚確認済みの画像・Canvas・PDF 正解データは第三者コンテンツを含むためリポジトリ外キャッシュから読み込む
const visualCasesPath = resolve(cacheDir, "visual-cases.json");
const VISUAL_DEV_CASES = existsSync(visualCasesPath) ? JSON.parse(readFileSync(visualCasesPath, "utf8")) : [];

for (const vc of VISUAL_DEV_CASES) {
    allCases.push({ id: nextId("V", vc.pageId), evalAxis: "generalization", ambiguity: "clear", mode: "region-drag", ...vc });
}

// === 選択安定性バリエーション（evalAxis: "stability"、汎用性評価とは厳密に分離！）===
// 同一コンテンツに対し：数pxずらし(±4〜10px)・大まかな不正確選択・表示倍率(80%/125%/150%)・画面サイズ変更(1024x768 / 1440x900)
const STABILITY_SEEDS = [
    allCases.find(c => c.category === "partial-table-ocr" && c.pageId === "edu-ipa-10threats"),
    allCases.find(c => c.category === "pdf-callouts-ocr"),
    allCases.find(c => c.category === "pdf-borderless-table-ocr"),
    allCases.find(c => c.category === "table-empty-cells-ocr"),
    allCases.find(c => c.category === "flowchart-ocr"),
    allCases.find(c => c.category === "table-overflow-root-dom"),
    allCases.find(c => c.category === "heading-body-dom" && c.split === "dev"),
    allCases.find(c => c.category === "list-dom" && c.split === "dev"),
    allCases.find(c => c.category === "table-dom" && c.split === "dev"),
    allCases.find(c => c.category === "merged-table-dom" && c.split === "dev")
].filter(Boolean);

const SHIFTS = [
    { tag: "shift-tl", dx: -6, dy: -4, dw: 8, dh: 6 },
    { tag: "shift-br", dx: 5, dy: 4, dw: -6, dh: -4 },
    { tag: "loose", dx: -12, dy: -8, dw: 24, dh: 16 },
    { tag: "zoom125", zoom: 1.25 },
    { tag: "zoom80", zoom: 0.8 },
    { tag: "vp1024", viewport: { width: 1024, height: 768 } }
];

for (const seed of STABILITY_SEEDS) {
    for (const sh of SHIFTS) {
        if (!seed.rect && !seed.targetSelector) continue;
        const zoom = sh.zoom || 1.0;
        if (seed.targetSelector) {
            // DOM 要素ケース: ズーム・リサイズ後も同じ対象要素を実測矩形で追いかけ、shift/loose は px オフセットで適用
            const delta = sh.dx != null ? { dx: sh.dx, dy: sh.dy, dw: sh.dw, dh: sh.dh } : null;
            allCases.push({
                ...seed,
                id: nextId(`S-${sh.tag}-`, seed.pageId),
                evalAxis: "stability",
                stabilityTransform: sh.tag,
                zoom,
                ...(sh.viewport ? { viewport: sh.viewport } : {}),
                ...(delta ? { rectDelta: delta } : {})
            });
            continue;
        }
        // 画像ラップのズーム変更・位置シフトは正確に同じ対象を囲むように調整
        const r = seed.rect;
        const rect = sh.dx != null
            ? { x: Math.max(0, r.x + sh.dx), y: Math.max(0, r.y + sh.dy), width: Math.max(20, r.width + sh.dw), height: Math.max(20, r.height + sh.dh) }
            : { x: Math.round(r.x * zoom), y: Math.round(r.y * zoom), width: Math.round(r.width * zoom), height: Math.round(r.height * zoom) };
        if (sh.viewport && rect.x + rect.width > sh.viewport.width) continue;
        allCases.push({
            ...seed,
            id: nextId(`S-${sh.tag}-`, seed.pageId),
            evalAxis: "stability",
            stabilityTransform: sh.tag,
            zoom,
            ...(sh.viewport ? { viewport: sh.viewport } : {}),
            rect
        });
    }
}

// === 曖昧境界ケース（ambiguity: "boundary_clipped"：文字や罫線が境界に重なる選択を別途分類！）===
const BOUNDARY_SEEDS = allCases.filter(c => c.split === "dev" && c.evalAxis === "generalization" && c.rect && c.rect.width >= 200 && c.rect.height >= 60).slice(0, 15);
for (const seed of BOUNDARY_SEEDS) {
    const r = seed.rect;
    allCases.push({
        ...seed,
        id: nextId("B", seed.pageId),
        evalAxis: "stability",
        ambiguity: "boundary_clipped",
        ...(seed.targetSelector
            ? { rectDelta: { dx: 14, dy: 8, dw: -28, dh: -16 } }
            : { rect: { x: r.x + 14, y: r.y + 8, width: Math.max(40, r.width - 28), height: Math.max(30, r.height - 16) } })
    });
}

const devCases = allCases.filter(c => c.split === "dev");
const holdoutCases = allCases.filter(c => c.split === "holdout");

const summarize = (list) => ({
    cases: list.length,
    generalization: list.filter(c => c.evalAxis === "generalization" && c.ambiguity === "clear").length,
    stability: list.filter(c => c.evalAxis === "stability" && c.ambiguity === "clear").length,
    boundaryAmbiguous: list.filter(c => c.ambiguity !== "clear").length,
    pages: new Set(list.map(c => c.pageId)).size,
    domains: new Set(list.map(c => c.domain)).size,
    fields: new Set(list.map(c => c.field)).size,
    categories: Object.fromEntries([...list.reduce((m, c) => m.set(c.category, (m.get(c.category) || 0) + 1), new Map()).entries()].sort())
});

writeFileSync(resolve(cacheDir, "suite-dev.json"), JSON.stringify({
    generatedAt: new Date().toISOString(), snapshotRoot: cacheDir, stats: summarize(devCases), cases: devCases
}, null, 2));
writeFileSync(resolve(cacheDir, "suite-holdout.json"), JSON.stringify({
    generatedAt: new Date().toISOString(), snapshotRoot: cacheDir, stats: summarize(holdoutCases), cases: holdoutCases
}, null, 2));
writeFileSync(resolve(cacheDir, "suite-all-meta.json"), JSON.stringify({
    generatedAt: new Date().toISOString(),
    total: summarize(allCases),
    dev: summarize(devCases),
    holdout: summarize(holdoutCases),
    holdoutPageRatio: new Set(holdoutCases.map(c => c.pageId)).size / new Set(allCases.map(c => c.pageId)).size
}, null, 2));

console.log("=== FULL SUITE SUMMARY ===");
console.log(JSON.stringify({ total: summarize(allCases), dev: summarize(devCases), holdout: summarize(holdoutCases) }, null, 2));
