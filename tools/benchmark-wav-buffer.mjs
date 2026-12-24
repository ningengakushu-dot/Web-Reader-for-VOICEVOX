import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const baseline = process.argv[2] ?? '';
assert.match(baseline, /^[0-9a-f]{7,40}$/i, 'Usage: node tools/benchmark-wav-buffer.mjs <baseline-commit>');
const sources = [
    execFileSync('git', ['show', `${baseline}:constants.js`], { cwd: fileURLToPath(root), encoding: 'utf8' }),
    await readFile(new URL('constants.js', root), 'utf8')
];
const { chromium } = createRequire(new URL('./ocr-e2e/package.json', import.meta.url))('playwright-core');
const browser = await chromium.launch({
    executablePath: process.env.OCR_CHROMIUM || chromium.executablePath(),
    headless: true
});

async function measure(page, size, verify = false) {
    return page.evaluate(async ({ size, verify }) => {
        // Prepare the identical HTTP-body bytes outside the measured code.
        const bytes = new Uint8Array(size);
        bytes.fill(36);
        bytes.set([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);
        const response = new Response(new ReadableStream({
            start(controller) {
                for (let offset = 0; offset < bytes.length; offset += 65536) {
                    controller.enqueue(bytes.subarray(offset, offset + 65536));
                }
                controller.close();
            }
        }));
        const NativeUint8Array = globalThis.Uint8Array;
        let allocatedBytes = 0;
        // Count explicit JS allocations inside the receiving function. Native
        // Blob/media storage and process memory are outside this measurement.
        globalThis.Uint8Array = new Proxy(NativeUint8Array, {
            construct(target, args, newTarget) {
                if (typeof args[0] === 'number') allocatedBytes += args[0];
                return Reflect.construct(target, args, newTarget);
            }
        });
        let blob;
        const start = performance.now();
        try {
            blob = await readBlobResponseWithLimit(response);
        } finally {
            globalThis.Uint8Array = NativeUint8Array;
        }
        const elapsedMs = performance.now() - start;
        const exact = !verify || new NativeUint8Array(await blob.arrayBuffer())
            .every((value, index) => value === bytes[index]);
        return { elapsedMs, allocatedBytes, exact: exact && blob.size === size && blob.type === 'audio/wav' };
    }, { size, verify });
}

try {
    const pages = [];
    for (const source of sources) {
        const page = await browser.newPage();
        await page.addScriptTag({ content: source });
        pages.push(page);
    }
    const results = [];
    for (const size of [64 * 1024, 1024 * 1024, 8 * 1024 * 1024]) {
        const samples = [[], []];
        for (const page of pages) assert.equal((await measure(page, size, true)).exact, true);
        for (let trial = 0; trial < 12; trial++) {
            for (const index of trial % 2 ? [1, 0] : [0, 1]) {
                const sample = await measure(pages[index], size);
                assert.equal(sample.exact, true);
                samples[index].push(sample);
            }
        }
        results.push({ size, baseline: samples[0], candidate: samples[1] });
    }
    console.log(JSON.stringify({ baseline, browser: browser.version(), trialsPerVariant: 12, results }, null, 2));
} finally {
    await browser.close();
}
