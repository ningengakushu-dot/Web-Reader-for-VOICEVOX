// 追加の公開Webページ候補（SVG図・フロー図・白書グラフ・大学・EC仕様表・マニュアル・追加ホールドアウト）を
// 探索し、discovered-full.json へマージするスクリプト。
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromeExecutable, chromium } from "./deps.mjs";

const rawCacheDir = process.argv[2] || process.env.READING_EVAL_CACHE;
if (!rawCacheDir) {
    console.error("Usage: node tools/reading-eval/discover-extra.mjs <cacheDir> (or set READING_EVAL_CACHE)");
    process.exit(1);
}
const cacheDir = resolve(rawCacheDir);
const basePath = resolve(cacheDir, "discovered-full.json");
const base = JSON.parse(readFileSync(basePath, "utf8"));

const EXTRA = [
    // SVG / フローチャート / 構成図
    { id: "tech-k8s-arch", domain: "kubernetes.io", field: "技術解説", split: "dev",
      url: "https://kubernetes.io/ja/docs/concepts/overview/components/", note: "Kubernetes構成SVG図・見出し・箇条書き" },
    { id: "tech-git-book", domain: "git-scm.com", field: "技術解説", split: "dev",
      url: "https://git-scm.com/book/ja/v2/%E4%BD%BF%E3%81%84%E5%A7%8B%E3%82%81%E3%82%8B-Git%E3%81%AE%E5%9F%BA%E6%9C%AC", note: "Git分岐図・工程図画像・本文混在" },
    { id: "tech-git-branch", domain: "git-scm.com", field: "技術解説", split: "dev",
      url: "https://git-scm.com/book/ja/v2/Git-%E3%81%AE%E3%83%96%E3%83%A9%E3%83%B3%E3%83%81%E6%A9%9F%E8%83%BD-%E3%83%96%E3%83%A9%E3%83%B3%E3%83%81%E3%81%A8%E3%81%AF", note: "Gitブランチ図・ポインタ矢印図" },
    { id: "tech-mermaid-flow", domain: "mermaid.js.org", field: "技術解説", split: "dev",
      url: "https://mermaid.js.org/syntax/flowchart.html", note: "インラインSVGフローチャート(<svg><text>)・矢印・分岐" },
    { id: "tech-pg-types", domain: "postgresql.jp", field: "技術解説", split: "holdout",
      url: "https://www.postgresql.jp/document/16/html/datatype-numeric.html", note: "PostgreSQL数値型仕様表・記号・範囲" },
    { id: "tech-mdn-svg-text", domain: "developer.mozilla.org", field: "技術解説", split: "dev",
      url: "https://developer.mozilla.org/ja/docs/Web/SVG/Element/text", note: "MDN SVG text解説・インラインSVG" },

    // 統計・白書（グラフ・凡例・注釈・キャプション）
    { id: "stat-soumu-wp", domain: "soumu.go.jp", field: "統計・グラフ", split: "dev",
      url: "https://www.soumu.go.jp/johotsusintokei/whitepaper/ja/r06/html/nd111100.html", note: "総務省情報通信白書・グラフ画像・統計表・注釈" },
    { id: "stat-soumu-wp2", domain: "soumu.go.jp", field: "統計・グラフ", split: "dev",
      url: "https://www.soumu.go.jp/johotsusintokei/whitepaper/ja/r06/html/nd211100.html", note: "情報通信白書・図表・箇条書き" },

    // 大学・教育・図書館
    { id: "edu-osakau-about", domain: "osaka-u.ac.jp", field: "教育・研究", split: "dev",
      url: "https://www.osaka-u.ac.jp/ja/guide/about", note: "大阪大学概要・表・見出し" },
    { id: "edu-tohoku-about", domain: "tohoku.ac.jp", field: "教育・研究", split: "dev",
      url: "https://www.tohoku.ac.jp/japanese/profile/about/01/about0101/", note: "東北大学・基本データ表・本文" },
    { id: "edu-ndl-use", domain: "ndl.go.jp", field: "教育・研究", split: "holdout",
      url: "https://www.ndl.go.jp/jp/use/index.html", note: "国立国会図書館利用案内・複数カラム・表" },

    // EC・製品スペック比較
    { id: "ec-apple-mac", domain: "apple.com", field: "EC・製品仕様", split: "dev",
      url: "https://www.apple.com/jp/mac/compare/", note: "Macスペック比較表・アイコン・数値単位" },
    { id: "ec-canon-spec", domain: "canon.jp", field: "EC・製品仕様", split: "holdout",
      url: "https://personal.canon.jp/product/camera/eos/r6mk2/spec", note: "カメラ仕様表・多列スペック・記号" },

    // 医療・交通・法律・百科
    { id: "life-courts-top", domain: "courts.go.jp", field: "医療・交通・法律", split: "dev",
      url: "https://www.courts.go.jp/saiban/index.html", note: "裁判所・手続き案内・リンク構造" },
    { id: "ref-wiki-pref2", domain: "ja.wikipedia.org", field: "百科事典", split: "dev",
      url: "https://ja.wikipedia.org/wiki/%E9%83%BD%E9%81%93%E5%BA%9C%E7%9C%8C%E3%81%AE%E4%BA%BA%E5%8F%A3%E4%B8%80%E8%A6%A7", note: "都道府県人口一覧・多列数値結合表" },
    { id: "man-git-cheat", domain: "docs.docker.com", field: "マニュアル", split: "holdout",
      url: "https://docs.docker.com/get-started/docker-overview/", note: "Docker概要・アーキテクチャ図・英語技術文書" }
];

const browser = await chromium.launch({ executablePath: chromeExecutable, headless: true, args: ["--lang=ja-JP"] });
const added = [];
try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ja-JP" });
    const page = await context.newPage();
    for (const item of EXTRA) {
        const started = Date.now();
        try {
            const resp = await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 25000 });
            await page.waitForLoadState("networkidle", { timeout: 7000 }).catch(() => {});
            await page.waitForTimeout(800);
            const status = resp?.status() ?? 0;
            const info = await page.evaluate(() => {
                const title = document.title;
                const textLen = (document.body?.innerText || "").replace(/\s/g, "").length;
                const tables = [...document.querySelectorAll("table")].filter(t => {
                    const r = t.getBoundingClientRect(); return r.width >= 120 && r.height >= 40;
                });
                const mergedTableCount = tables.filter(t => [...t.querySelectorAll("td,th")].some(c => c.colSpan > 1 || c.rowSpan > 1)).length;
                const svgs = [...document.querySelectorAll("svg")].filter(s => {
                    const r = s.getBoundingClientRect(); return r.width >= 80 && r.height >= 50;
                });
                const svgWithTextCount = svgs.filter(s => s.querySelectorAll("text,tspan").length > 0).length;
                const canvasCount = [...document.querySelectorAll("canvas")].filter(c => {
                    const r = c.getBoundingClientRect(); return r.width >= 80 && r.height >= 50;
                }).length;
                const largeImgCount = [...document.querySelectorAll("img")].filter(i => {
                    const r = i.getBoundingClientRect(); return r.width >= 180 && r.height >= 80 && i.naturalWidth > 0;
                }).length;
                return { title, textLen, tableCount: tables.length, mergedTableCount,
                    svgCount: svgs.length, svgWithTextCount, canvasCount, largeImgCount, rubies: document.querySelectorAll("ruby").length, verticalNodes: 0 };
            });
            const entry = { ...item, ok: status >= 200 && status < 400 && info.textLen > 100, status, finalUrl: page.url(), ms: Date.now() - started, ...info };
            added.push(entry);
            console.log(`[${entry.ok ? "OK" : "NG"} ${status}] ${item.id} (${item.field}/${item.split}) txt=${info.textLen} tbl=${info.tableCount}(m=${info.mergedTableCount}) svg=${info.svgCount}(t=${info.svgWithTextCount}) cvs=${info.canvasCount} img=${info.largeImgCount}`);
        } catch (err) {
            const firstLine = err.message.split("\n")[0];
            added.push({ ...item, ok: false, error: firstLine, ms: Date.now() - started });
            console.log(`[ERR] ${item.id}: ${firstLine}`);
            if (!added.some(a => a.ok) && /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/.test(firstLine)) {
                process.exitCode = 2;
                break;
            }
        }
    }
} finally {
    await browser.close();
}

const byId = new Map(base.catalog.map(c => [c.id, c]));
for (const a of added) byId.set(a.id, a);
base.catalog = [...byId.values()];
writeFileSync(basePath, JSON.stringify(base, null, 2));
console.log(`Merged. Total OK pages: ${base.catalog.filter(c => c.ok).length}`);
