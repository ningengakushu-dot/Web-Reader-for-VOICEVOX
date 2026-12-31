// worktree・本体リポジトリのどちらから実行しても tools/ocr-e2e の依存を解決する共通ローダー。
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function findOcrE2ePackage() {
    let dir = here;
    for (let i = 0; i < 8; i++) {
        const candidate = resolve(dir, "tools", "ocr-e2e", "node_modules", "playwright-core");
        if (existsSync(candidate)) return resolve(dir, "tools", "ocr-e2e", "package.json");
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    throw new Error("tools/ocr-e2e/node_modules が見つかりません。tools/ocr-e2e で npm install を実行してください。");
}

const pkgPath = findOcrE2ePackage();
const req = createRequire(pkgPath);

export const playwrightCore = req("playwright-core");
export const chromium = playwrightCore.chromium;
export const napiCanvas = req("@napi-rs/canvas");
export const tesseractJs = req("tesseract.js");
export const repoRoot = resolve(here, "..", "..");
export const chromeExecutable = process.env.OCR_CHROMIUM
    || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
