/** Run the real node -e boundary without screen access or language downloads. */
import assert from 'node:assert/strict';
import { execFileAsync, OCR_CHILD_SCRIPT } from './state';
import { ocrChildFailure } from './interaction-actions';
import { doctorOcrOptions } from './interaction-context';

// Keep a handle open like a Tesseract worker thread. A failed startup can call
// errorHandler without ever resolving createWorker or handing back a worker.
const fakeTesseract = 'data:text/javascript,' + encodeURIComponent(String.raw`
  export async function createWorker(lang, oem, { errorHandler }) {
    if (lang !== 'eng') throw Error('wrong language');
    const handle = setInterval(() => {}, 1000);
    if (process.argv[1] === 'startup') {
      errorHandler('language unavailable');
      return new Promise(() => {});
    }
    return {
      loadLanguage() { throw Error('deprecated loadLanguage'); },
      initialize() { throw Error('deprecated initialize'); },
      async recognize(image, { rectangle }, output) {
        if (image === 'missing') throw Error('image unavailable');
        if (!output.text || output.blocks !== false || output.hocr !== false || output.tsv !== false) throw Error('unexpected output');
        return { data: { text: image + '  \r\n\n\n' + (rectangle ? JSON.stringify(rectangle) : 'full'), confidence: 94 } };
      },
      async terminate() {
        clearInterval(handle);
        await new Promise(resolve => process.stderr.write('terminated', resolve));
      },
    };
  }
`);

async function child(image: string, rectangle?: ReturnType<typeof doctorOcrOptions>['rectangle']) {
  const args = ['-e', OCR_CHILD_SCRIPT, image, fakeTesseract];
  if (rectangle) args.push(JSON.stringify(rectangle));
  const { stdout, stderr } = await execFileAsync(process.execPath, args, { timeout: 5000 });
  assert.equal(stderr, image === 'startup' ? '' : 'terminated', 'terminate exactly once, even on recognition failure');
  return JSON.parse(stdout);
}

async function main() {
  const screen = { width: 1440, height: 900 };
  const { rectangle: sample, timeoutMs } = doctorOcrOptions('darwin', screen);
  assert.equal(timeoutMs, 15000);
  assert.deepEqual(sample, { left: 0, top: 0, width: 512, height: 96 });
  assert.deepEqual(doctorOcrOptions('darwin', { width: 160, height: 48 }, '3500'), {
    timeoutMs: 3500, rectangle: { left: 0, top: 0, width: 160, height: 48 },
  });
  assert.deepEqual(doctorOcrOptions('win32', screen), { timeoutMs: 5000, rectangle: undefined });
  assert.deepEqual(await child('menu bar.png', sample), {
    ok: true, stage: 'recognize', text: `menu bar.png\n\n${JSON.stringify(sample)}`, confidence: 94,
  });
  assert.equal((await child('ordinary')).text, 'ordinary\n\nfull');
  const failed = await child('missing');
  assert.deepEqual(failed, { ok: false, stage: 'worker_or_recognition', error: 'image unavailable' });
  assert.equal((await child('startup')).error, 'language unavailable');

  const timeout = ocrChildFailure({
    killed: true, signal: 'SIGTERM', code: null, message: 'Command failed: node -e SCRIPT',
    stderr: 'warning\nmore detail', stdout: JSON.stringify(failed),
  }, 5000);
  assert.equal(timeout.stage, 'timeout');
  assert.match(timeout.error, /^OCR timed out after 5000 ms: image unavailable; stderr: warning more detail$/);
  const exit = ocrChildFailure({ code: 1, message: 'Command failed: node -e SCRIPT', stderr: 'worker crashed' }, 5000);
  assert.equal(exit.stage, 'child_exit');
  assert.equal(exit.error, 'OCR child exited with code 1; stderr: worker crashed');
  assert.equal(ocrChildFailure({ code: 'ENOENT', message: 'spawn ENOENT' }, 5000).stage, 'spawn');
  console.log('desktop OCR regression: ok');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
