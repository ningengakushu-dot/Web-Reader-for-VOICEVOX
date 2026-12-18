import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('./ocr-e2e/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.OCR_CHROMIUM });
try {
    const page = await browser.newPage();
    await page.setContent('<style>body{font:20px/2 sans-serif}</style><div></div>');
    for (const file of ['dom-text.js', 'background-speech.js']) {
        await page.addScriptTag({ path: fileURLToPath(new URL('../' + file, import.meta.url)) });
    }
    const title = '・更新プログラムの適用';
    const body = 'ABCサービスの管理者が担当します。';
    for (const [separator, pause] of [
        ['<br>', true], ['<span><br></span>', true], ['<br><br>', true],
        ['<br aria-hidden="true">', true], ['<br hidden>', false], ['<span hidden><br></span>', false],
        ['<wbr>', false], ['', false]
    ]) {
        const result = await page.evaluate(async ({ title, body, separator }) => {
            const div = document.querySelector('div');
            div.style.width = separator ? 'auto' : '150px';
            div.innerHTML = '<strong>' + title + '</strong>' + separator + '<span>' + body + '</span>';
            const region = await VVRadioDomText.collectRegionText(div.getBoundingClientRect());
            return { text: region.text, chunks: splitText(region.text), ok: region.ok };
        }, { title, body, separator });
        assert.equal(result.ok, true);
        assert.equal(result.text, title + (pause ? '\n' : '') + body, separator);
        assert.equal(result.chunks.length, pause ? 2 : 1, separator);
    }
    console.log('region-breaks-browser: ok');
} finally {
    await browser.close();
}
