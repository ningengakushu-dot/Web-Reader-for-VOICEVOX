const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ctx = vm.createContext({
    document: { createElement: () => ({ getContext: () => ({ drawImage() {} }) }) }
});
for (const file of ["ocr-image.js", "ocr-refine.js", "ocr-common.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), ctx);
}
const page = (text, end = 291) => [{ paragraphs: [{ lines: [
    { text: "今日の授業は国語です。", confidence: 93, bbox: { x0: 92, x1: 119, y0: 21, y1: 320 } },
    { text, confidence: 75, bbox: { x0: 35, x1: 61, y0: 22, y1: end } }
] }] }];
const original = "明日 学校 へ 行く ね。";
const longer = "明日は学校へ行くね。";
const first = "今日の授業は国語です。";
const source = first + "\n\n" + original;
const compact = original.replace(/\s/g, "");
const check = async (base, variants, result, expected, expectedCalls) => {
    let calls = 0;
    const worker = { async recognize() {
        calls++;
        return { data: { text: result, confidence: 88 } };
    } };
    const out = await ctx.confirmVerticalOmission(source, base, variants, { width: 150, height: 430 }, worker);
    assert.equal(out, first + "\n\n" + expected);
    assert.equal(calls, expectedCalls);
};
(async () => {
    await check(page(compact), [page(longer)], longer, longer, 1);
    await check(page(compact), [page(longer)], compact, original, 1);
    await check(page(compact, 262), [page(longer)], longer, original, 0);
    await check(page(compact), [page(longer), page(longer.replace("は", "も"))], longer, original, 0);
    await check(page(compact), [page(compact)], longer, original, 0);
    await check(page(compact), [page(longer.replace("は", "日"))], longer, original, 0);
    console.log("vertical omission checks: OK");
})().catch(error => { console.error(error); process.exitCode = 1; });
