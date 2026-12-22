// npm run test:phone: the phone flow in two real, separate browsers.
//
// One browser is the desktop with an org open, the other is Bob's phone. The
// phone has a virtual authenticator, which makes real passkeys and signs with
// them, minus the finger. Everything else is the real page on real Testnet.
//
//   npm run test:phone                     builds are served from web/dist
//   npm run test:phone -- <url>            test a deployed page instead
//
// Needs Edge or Chrome; set BROWSER_PATH if it is somewhere unusual.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserPath = [
  process.env.BROWSER_PATH,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((p) => p && existsSync(p));
if (!browserPath) throw new Error('no Edge or Chrome found, set BROWSER_PATH');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const started = Date.now();
const log = (line) => console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  ${line}`);

async function until(what, check, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
}

/** A browser with a profile of its own, driven over the DevTools protocol. */
async function openBrowser(name, port, width, height) {
  const profile = mkdtempSync(path.join(tmpdir(), `lanyard-${name}-`));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    '--no-first-run',
    'about:blank',
  ];
  const child = spawn(browserPath, args, { stdio: 'ignore' });
  const targets = await until(`${name} to start`, async () => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    return list.find((t) => t.type === 'page');
  });
  const socket = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  socket.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description);
    else if (m.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true });
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      pending.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  cleanups.push(async () => {
    await send('Browser.close').catch(() => {});
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(5000)]);
    child.kill();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (e) {
      // Windows can hold on to the files a while longer. Not a failed test.
      console.warn(`could not delete ${profile}: ${e.code}`);
    }
  });
  await send('Page.enable');
  await send('Runtime.enable');

  const run = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const text = () => run('document.body.innerText');
  return {
    name,
    errors,
    send,
    run,
    text,
    goto: (url) => send('Page.navigate', { url }),
    sees: (what, seconds) =>
      until(`${name} to show "${what}"`, async () => (await text()).toLowerCase().includes(what.toLowerCase()), seconds),
    /** Press the first enabled button whose label starts with `label`. */
    press: (label, seconds = 30, within = 'document') =>
      until(
        `${name}: button "${label}"`,
        () =>
          run(`(() => {
        const b = [...(${within}).querySelectorAll('button')].find(
          (b) => !b.disabled && b.offsetParent && b.innerText.trim().startsWith(${JSON.stringify(label)}));
        b?.click();
        return Boolean(b);
      })()`),
        seconds,
      ),
    /** The link behind "Copy link". */
    async copied() {
      await run(
        `(() => { navigator.clipboard.writeText = async (t) => { window.copiedLink = t; }; window.copiedLink = null; })()`,
      );
      await this.press('Copy link');
      return until('the copied link', () => run('window.copiedLink'));
    },
    async shot(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(file, Buffer.from(data, 'base64'));
    },
  };
}

async function serve() {
  const child = spawn(
    process.execPath,
    [path.join(root, 'node_modules/vite/bin/vite.js'), 'preview', '--port', '4179', '--strictPort'],
    {
      cwd: path.join(root, 'web'),
      stdio: 'ignore',
    },
  );
  cleanups.push(async () => child.kill());
  // Passkeys need a name, not a number: localhost works, 127.0.0.1 doesn't.
  const url = 'http://localhost:4179/';
  await until('the page to be served', async () => (await fetch(url)).ok);
  return url;
}

/** Type an amount into a form, the way React notices. */
const setAmount = (form, amount) => `(() => {
  const input = document.querySelector('${form} input[type=number]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${amount}');
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`;

/** Tick exactly these people in the desktop's payment form. */
const tick = (people) => `(() => {
  for (const box of document.querySelectorAll('form.pay input[type=checkbox]')) {
    const wanted = ${JSON.stringify(people)}.some((p) => box.parentElement.innerText.includes(p));
    if (box.checked !== wanted) box.click();
  }
})()`;

async function main() {
  const shots = process.env.SHOTS;
  const url = process.argv[2] ?? (await serve());
  const [desktop, phone] = await Promise.all([openBrowser('desktop', 9351, 1200, 1000), openBrowser('phone', 9352, 412, 860)]);
  await phone.send('WebAuthn.enable');
  await phone.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  // SHOTS=<folder> keeps a picture of both screens at each stage.
  const snap = async (name) => {
    if (!shots) return;
    await Promise.all([desktop, phone].map((b) => b.shot(path.join(shots, `${name}-${b.name}.png`))));
  };

  await desktop.goto(`${url}#try`);
  await desktop.press('Open an org');
  await desktop.sees('Be Bob on your own phone', 150);
  log('desktop: an org is open');

  await desktop.press('Show the code');
  await snap('1-code');
  const invite = await desktop.copied();
  await phone.goto(invite);
  await phone.sees('You are Bob');
  await until('the invitation to be checked', () => phone.run("!document.querySelector('.phone .primary').disabled"));
  await snap('2-join');
  await phone.press('1. Make a passkey');
  await phone.press('2. Sign, and take the badge', 60);
  await phone.sees('Your badge is on this phone', 60);
  await snap('3-badge');
  log("phone: has Bob's badge, on a passkey");

  await desktop.sees("Bob's badge is on your phone now", 30);
  await desktop.run(setAmount('form.pay', 150));
  await desktop.run(tick(['Bob', 'Dave']));
  await desktop.press('Ask for approval');
  await desktop.sees('waiting for Bob', 40);
  await snap('4-request');
  await phone.goto(await desktop.copied());
  await phone.sees('Pay 150 XLM from Ops?');
  await phone.sees('Dave (ops)');
  await snap('5-approve');
  await phone.press('Approve as Bob');
  await phone.sees('Paid.', 60);
  log('phone: approved 150 XLM that Dave had asked for on the desktop');
  await desktop.sees('Bob + Dave', 40);
  await snap('6-paid');
  log('desktop: saw the payment arrive');

  // Opening the same link again says so, and offers nothing to approve.
  await phone.run('location.reload()');
  await phone.sees('This has been paid already', 30);

  // One click asks Bob again, for a second payment he can look at in a new tab.
  await desktop.press('Ask Bob to approve a payment');
  await desktop.sees('waiting for Bob', 40);
  await desktop.press('Hide the code');

  // The admins try to take Bob's badge, and Bob refuses with a fingerprint.
  await desktop.press('Lost phone', 30, "[...document.querySelectorAll('tr')].find((r) => r.innerText.startsWith('Bob'))");
  await phone.goto(`${url}#badge`);
  await phone.sees('Two admins say you lost this phone', 60);
  await snap('7-recovery');
  await phone.press('I still have this phone');
  await phone.sees('Refused. Your badge stays on this phone', 60);
  log("phone: refused the admins' recovery");

  // The phone starts payments too: 30 XLM alone is within the daily limit,
  // 120 more is not, and becomes a request to pass on.
  await phone.press('Pay', 30, "document.querySelector('form.ask')");
  await phone.sees('Paid.', 60);
  await phone.run(setAmount('form.ask', 120));
  await phone.press('Pay', 30, "document.querySelector('form.ask')");
  await phone.sees('this account needs one more person', 60);
  log('phone: paid 30 XLM alone, and got a link to pass on for 120');

  // Coming back to the invitation, in every state a browser can be in.
  const reopen = async (change) => {
    await phone.run(change);
    await phone.goto('about:blank');
    await phone.goto(invite);
  };
  await reopen(`localStorage.setItem('lanyard-joining', localStorage.getItem('lanyard-badge'));
    localStorage.removeItem('lanyard-badge')`);
  await phone.sees('Your badge is on this phone', 30);
  log('phone: a join that was cut off after the badge moved picks up where it left off');
  await reopen(`localStorage.setItem('lanyard-badge',
    JSON.stringify({ ...JSON.parse(localStorage.getItem('lanyard-badge')), badge: 'another' }))`);
  await phone.sees('This browser already has a badge', 30);
  await reopen('localStorage.clear()');
  await phone.sees('This invitation has been used', 30);
  log('phone: the invitation does not work twice, or replace another badge unasked');

  const errors = [...desktop.errors, ...phone.errors];
  if (errors.length) throw new Error(`errors in the page:\n${errors.join('\n')}`);
  log('all good');
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  console.error(`\nFAILED: ${e.message}`);
} finally {
  await Promise.all(cleanups.map((c) => c()));
}
process.exit(failed ? 1 : 0);
