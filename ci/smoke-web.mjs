// Plays smoke-steps.txt through the web build in headless Chromium and fails if
// the page reports an error, the game stops or logs an error, or the cleared
// puzzle is not saved or does not survive a reload.
//
// Setup: (cd ci && npm ci && npx playwright install --only-shell chromium)
// Usage: node ci/smoke-web.mjs <build directory> <output directory>
//
// Screenshots of each step and the console log go to the output directory.
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

if (process.argv.length !== 4) {
    console.error('usage: node smoke-web.mjs <build directory> <output directory>');
    process.exit(2);
}
const [build, out] = process.argv.slice(2);
const timeLimit = 5 * 60 * 1000; // A run takes about one minute.
const saveFile = '/appdata/Maple/maple_savedata';
const clearedMark = 'MOA001_Clear';
// Known error: Deploy/ lacks Asset/Script/Localization-en (#20). smoke.sh skips it too.
const knownError = /Couldn.t open lua file\. \(Asset\/Script\/Localization-en\)/;

const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = createServer(async (request, response) => {
    const name = path.basename(new URL(request.url, 'http://localhost').pathname);
    try {
        const content = await readFile(path.join(build, name));
        response.writeHead(200, {
            'Content-Type': contentTypes[path.extname(name)] ?? 'application/octet-stream',
            'Content-Length': content.length,
        });
        response.end(content);
    } catch {
        response.writeHead(404).end();
    }
});

const log = [];
const errors = [];

async function checkRunning(page, step) {
    const message = await page.evaluate(() =>
        document.getElementById('overlay').hidden ? null : document.getElementById('message').textContent);
    if (message !== null)
        throw new Error(`the page shows "${message}" at step "${step}"`);

    // The game draws from requestAnimationFrame, so it has stopped when it no longer asks for frames.
    const frames = await page.evaluate(() => window.requestedFrames);
    try {
        await page.waitForFunction((count) => window.requestedFrames > count + 1, frames,
            { timeout: 5000, polling: 50 });
    } catch {
        throw new Error(`the game stopped drawing at step "${step}"`);
    }
}

// "started" and "failed" are variables of the page (Source/Game/Web/shell.html).
async function waitForStart(page) {
    await page.waitForFunction(() => started || failed, null, { timeout: 60000 });
    await checkRunning(page, 'start');
}

async function play(page) {
    // The canvas is not 800x480 in this window, so the clicks also check the scaling.
    const canvas = await page.locator('#canvas').boundingBox();
    const scale = canvas.width / 800;
    let shots = 0;

    // The engine reads the input state once a frame, so press and release must
    // land in different frames.
    const actions = {
        async settle(seconds, name) {
            await sleep(seconds * 1000);
            shots++;
            await page.screenshot({ path: path.join(out, `${String(shots).padStart(2, '0')}-${name}.png`) });
        },
        async click(...positions) {
            for (let i = 0; i + 1 < positions.length; i += 2) {
                await page.mouse.move(canvas.x + positions[i] * scale, canvas.y + positions[i + 1] * scale);
                await sleep(50);
                await page.mouse.down();
                await sleep(150);
                await page.mouse.up();
                await sleep(200);
            }
        },
        async key(name) {
            await page.keyboard.down(name);
            await sleep(150);
            await page.keyboard.up(name);
        },
        // The title has no Quit button on the web, and Escape must not quit either.
        async quit(x, y) {
            await actions.click(x, y);
            await actions.key('Escape');
            await sleep(1000);
        },
    };

    const steps = await readFile(new URL('smoke-steps.txt', import.meta.url), 'utf8');
    for (const step of steps.split('\n')) {
        const [action, ...values] = step.trim().split(/\s+/);
        if (action === '' || action.startsWith('#'))
            continue;
        if (!Object.hasOwn(actions, action))
            throw new Error(`unknown step "${action}" in smoke-steps.txt`);
        await actions[action](...values);
        await checkRunning(page, step);
    }
}

async function checkSaved(page, when) {
    const saved = await page.evaluate(([file, mark]) => {
        try {
            return new TextDecoder('latin1').decode(FS.readFile(file)).includes(mark);
        } catch {
            return false; // No such file.
        }
    }, [saveFile, clearedMark]);
    if (!saved)
        throw new Error(`the save data does not record the first puzzle as cleared ${when}`);
}

await mkdir(out, { recursive: true });
let browser;
let page;
let deadline;
try {
    await new Promise((resolve) => server.listen(0, 'localhost', resolve));

    // SwiftShader renders WebGL without a GPU.
    browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    // A page stuck in a loop never answers Playwright; closing the browser ends the wait.
    deadline = setTimeout(() => {
        errors.push(`the run did not finish in ${timeLimit / 1000} seconds`);
        browser.close();
    }, timeLimit);
    page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
    page.on('console', (message) => {
        log.push(`[${message.type()}] ${message.text()}`);
        if (message.text().includes('<ERROR>') && !knownError.test(message.text()))
            errors.push(message.text());
    });
    page.on('pageerror', (error) => {
        log.push(`[exception] ${error.stack}`);
        errors.push(String(error));
    });
    await page.addInitScript(() => {
        const request = window.requestAnimationFrame;
        window.requestedFrames = 0;
        window.requestAnimationFrame = (callback) => {
            window.requestedFrames++;
            return request.call(window, callback);
        };
    });

    await page.goto(`http://localhost:${server.address().port}/Maple.html`);
    await waitForStart(page);
    await play(page);
    await checkSaved(page, 'after playing');

    // The new page starts from what the last one stored in IndexedDB.
    await page.reload();
    await waitForStart(page);
    await checkSaved(page, 'after a reload');
} catch (error) {
    errors.push(error.message);
    await page?.screenshot({ path: path.join(out, 'failure.png') }).catch(() => {});
} finally {
    clearTimeout(deadline);
    await browser?.close();
    server.close();
    await writeFile(path.join(out, 'console.log'), log.join('\n') + '\n');
}

if (errors.length > 0) {
    for (const error of errors)
        console.error(`FAIL: ${error}`);
    process.exit(1);
}
console.log('Web smoke run passed.');
