// The things that go wrong on an ordinary day, in a phone-sized Chrome: setup left half done, text
// left half typed, a list pasted in, a tick made on the way out, a slip undone, a second tab, a
// narrow screen, and a server that stops answering. Fails on any broken step or console error.
// scripts/smoke.ts covers the core loop when everything goes right.
// Needs an Amble server with AMBLE_DEV_LOGIN=1 serving the built app, on a throwaway database (see
// scripts/demo.ts). Most of it runs on a household of its own on the device; the last part joins the
// server's household as <email>.
// Usage: node scripts/everyday.ts <email>
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { joinHousehold, local } from './lib/household.ts';
import { steps, until } from './lib/steps.ts';

const server = new URL(process.env.AMBLE_URL ?? 'http://localhost:8787');
const email = process.argv[2];
if (!email) throw new Error('Usage: node scripts/everyday.ts <email>');

// The server, with a switch that stops it answering without refusing either: a home server out of reach.
let answering = true;
const proxy = http.createServer((req, res) => {
  if (!answering) return;
  const out = http.request(new URL(req.url!, server), { method: req.method, headers: { ...req.headers, host: server.host } }, (back) => {
    res.writeHead(back.statusCode!, back.headers);
    back.pipe(res);
  });
  out.on('error', () => res.destroy());
  req.pipe(out);
});
await new Promise<void>((ready) => proxy.listen(0, '127.0.0.1', ready));
const base = `http://localhost:${(proxy.address() as AddressInfo).port}`;

const browser = await chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
const phone = (): Promise<BrowserContext> => browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const { watch, check: step, finish } = steps('everyday');

const context = await phone();
context.setDefaultTimeout(8000);
let page = await context.newPage();
watch(page, [/ERR_|Failed to load resource/]);
const check = (name: string, fn: (p: Page) => Promise<void>) => step(page, name, fn);

const button = (p: Page, name: string | RegExp) => p.getByRole('button', { name, exact: typeof name === 'string' }).locator('visible=true').first();
const row = (p: Page, title: string) => p.getByRole('main').getByText(title, { exact: true }).locator('visible=true').first();
const tick = (p: Page, title: string) => p.getByRole('checkbox', { name: `Complete ${title}` }).locator('visible=true').first();
/** The + card's text box, whatever it's adding to. */
const box = (p: Page) => p.getByRole('dialog', { name: 'Add' }).locator('textarea');
const same = (got: unknown, want: unknown, what: string) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const titles = async (p: Page) => ((await (await local(p).get('/tasks?limit=1000')).json()) as { tasks: { title: string }[] }).tasks.map((t) => t.title).sort();
/** Amble back on screen, which reads everything again. */
const comeBack = (p: Page) => p.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })));
/** Pastes into the one-line box that has the cursor, which the app takes apart itself. */
const paste = (p: Page, text: string) =>
  p.evaluate((t) => {
    const data = new DataTransfer();
    data.setData('text/plain', t);
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
/** Types a task into the + card and closes the card again. */
async function add(p: Page, title: string) {
  await button(p, 'Add a task').click();
  await box(p).fill(title);
  await button(p, 'Add').click();
  await until(p, `Added "${title}"`);
  await p.keyboard.press('Escape');
  await p.getByRole('dialog', { name: 'Add' }).waitFor({ state: 'detached' });
}

// ---- setting up -------------------------------------------------------------------------------

await check('setup goes back a step at a time, and keeps its questions while the phone is away', async (p) => {
  await p.goto(base);
  await button(p, 'Get started').click();
  await p.getByLabel('What should Amble call you?').waitFor();
  if (!(await button(p, 'Start').isDisabled())) throw new Error('Start works with no name');
  await p.goBack();
  await button(p, 'Get started').click();
  await p.getByLabel('What should Amble call you?').fill('Robin');
  await button(p, 'Start').click();
  await until(p, 'Hi, Robin.');
  // Coming back to the app reads the session again, and by now there's someone in it.
  await comeBack(p);
  await p.waitForTimeout(1500);
  await until(p, 'Hi, Robin.');
  await button(p, 'Next').click();
  await button(p, 'Start planning').click();
  await p.getByRole('heading', { name: /^Here's today/ }).waitFor();
  await until(p, 'Tap the plus to add a task or start a list.');
});

await check('Stats and the calendar make nothing up for someone new', async (p) => {
  await p.getByRole('link', { name: 'Stats' }).click();
  await until(p, 'Patterns fill in here as things get done.');
  await until(p, "Nothing's piling up.");
  await p.getByRole('link', { name: 'Calendar' }).click();
  await until(p, 'Nothing planned this week yet.');
  // The week starts from today, with any days gone by after it.
  const first = await p.getByRole('main').locator('section button').first().innerText();
  if (!first.startsWith('Today')) throw new Error(`the week starts with "${first}"`);
  await p.getByRole('link', { name: 'Today' }).click();
});

// ---- adding -----------------------------------------------------------------------------------

await check('an empty add does nothing, and a half-typed one is still there after closing Amble', async (p) => {
  await button(p, 'Add a task').click();
  await box(p).fill('   ');
  await p.keyboard.press('Enter');
  await box(p).fill('book the campsite for');
  await p.waitForTimeout(400);
  await p.reload();
  await button(p, 'Add a task').click();
  same(await box(p).inputValue(), 'book the campsite for', 'what was typed');
  await box(p).press('End');
  await p.keyboard.type(' june 12');
  await button(p, 'Add').click();
  await until(p, /^Added "/);
  await p.keyboard.press('Escape');
  same((await titles(p)).length, 1, 'tasks');
  await button(p, 'Add a task').click();
  same(await box(p).inputValue(), '', 'the card after adding');
  await p.keyboard.press('Escape');
});

await check("a reminder this browser can't show says so", async (p) => {
  await button(p, 'Add a task').click();
  await box(p).fill('call the vet remind me tomorrow at 9');
  await button(p, 'Add').click();
  await until(p, /[Nn]otifications are (blocked|off)/);
  await p.keyboard.press('Escape');
});

await check('a pasted list is a task a line, and a very long one keeps all of its words', async (p) => {
  const before = await titles(p);
  await button(p, 'Add a task').click();
  await box(p).focus();
  await p.keyboard.insertText('- sweep the porch\n- wash the windows\n\n3. oil the hinges');
  await until(p, 'sweep the porch');
  await button(p, 'Add').click();
  await p.waitForTimeout(800);
  await p.keyboard.press('Escape');
  same((await titles(p)).filter((t) => !before.includes(t)), ['oil the hinges', 'sweep the porch', 'wash the windows'], 'pasted tasks');
  const long = `Long one ${'and another thing '.repeat(40)}the end`;
  await button(p, 'Add a task').click();
  await box(p).fill(long);
  await button(p, 'Add').click();
  await until(p, /^Added "Long one/);
  await p.keyboard.press('Escape');
  const { tasks } = (await (await local(p).get('/tasks?limit=1000')).json()) as { tasks: { title: string; notes: string | null }[] };
  const kept = tasks.find((t) => t.title.startsWith('Long one'))!;
  if (!`${kept.title} ${kept.notes}`.includes('the end')) throw new Error('the end of a long task was lost');
});

// ---- lists ------------------------------------------------------------------------------------

await check('a list starts from the + card, which keeps what was typed for it', async (p) => {
  await button(p, 'Add a task').click();
  await box(p).fill('sunscreen');
  await button(p, 'Group or list').click();
  await button(p, 'New list').click();
  await p.getByPlaceholder('Name the list').fill('Beach day');
  await button(p, 'Create').click();
  await p.waitForTimeout(900);
  same(await box(p).inputValue(), 'sunscreen', 'the card after making a list');
  await button(p, 'Add').click();
  await p.waitForTimeout(600);
  await p.keyboard.press('Escape');
  await p.getByRole('link', { name: 'Backlog' }).click();
  await p.getByRole('main').getByText('Beach day').locator('visible=true').first().click();
  await row(p, 'sunscreen').waitFor();
});

await check('a tick made on the way out of a list is kept, and can be undone', async (p) => {
  await p.getByPlaceholder('Add an item').fill('beach b');
  await paste(p, '- towels\n- umbrella\n3. snacks');
  await until(p, 'Added 3 items');
  same(await p.getByPlaceholder('Add an item').inputValue(), 'beach b', 'what was half typed');
  await p.getByPlaceholder('Add an item').fill('');
  await row(p, 'towels').click();
  await p.goBack();
  await p.waitForTimeout(700);
  await p.goForward();
  await row(p, 'umbrella').waitFor();
  await until(p, '3 on the list');
  await row(p, 'umbrella').click();
  await until(p, 'Checked off umbrella');
  await button(p, 'Undo').click();
  await until(p, '3 on the list');
});

// ---- a task -----------------------------------------------------------------------------------

await check('two quick taps finish a task once, and Undo brings it back', async (p) => {
  await p.getByRole('link', { name: 'Today' }).click();
  await add(p, 'mow the lawn');
  await tick(p, 'mow the lawn').dblclick({ delay: 20 });
  await until(p, 'Done: mow the lawn');
  await button(p, 'Undo').click();
  await tick(p, 'mow the lawn').waitFor();
});

await check('a task keeps half-typed steps, turns down a bad link, and never loses its title', async (p) => {
  await row(p, 'mow the lawn').click();
  await button(p, /^More details/).click();
  await p.getByLabel('Add a step').fill('sharpen the blade');
  await p.goBack();
  await row(p, 'mow the lawn').click();
  await until(p, 'sharpen the blade');
  await button(p, /^More details/).click();
  await p.getByLabel('Add a link').fill('not a link');
  await p.getByLabel('Notes', { exact: true }).focus();
  await until(p, "That doesn't look like a web link.");
  await p.getByLabel('Add a link').fill('');
  await p.getByLabel('Title').fill('  ');
  await p.getByLabel('Notes', { exact: true }).focus();
  await p.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Title"]')?.value === 'mow the lawn');
});

await check("notes being typed stay put when the task changes somewhere else", async (p) => {
  const notes = p.getByLabel('Notes', { exact: true });
  await notes.fill('half a thought');
  await local(p).patch(`/tasks/${p.url().split('/task/')[1]}`, { data: { notes: 'from the other phone', timeOfDay: 'evening' } });
  await comeBack(p);
  await p.getByRole('button', { name: 'Evening', pressed: true }).waitFor();
  same(await notes.inputValue(), 'half a thought', 'notes');
});

await check('a deadline can be typed, year and all, and typed over', async (p) => {
  const year = new Date().getFullYear() + 1;
  await p.locator('label', { hasText: 'No deadline' }).locator('input').focus();
  await p.keyboard.type(`1205${year}`);
  await until(p, `Dec 5, ${year}`);
  const due = p.locator('label', { hasText: `Dec 5, ${year}` }).locator('input');
  await p.getByLabel('Title').focus();
  await due.focus();
  // The first 1 is January all by itself.
  await p.keyboard.type(`1125${year}`, { delay: 60 });
  await until(p, `Nov 25, ${year}`);
});

await check('a task changed somewhere else shows it, and leaving puts nothing old back', async (p) => {
  const id = p.url().split('/task/')[1];
  await local(p).patch(`/tasks/${id}`, { data: { title: 'mow both lawns', notes: 'the back one too' } });
  await comeBack(p);
  await p.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Title"]')?.value === 'mow both lawns');
  same(await p.getByLabel('Notes', { exact: true }).inputValue(), 'the back one too', 'notes');
  await p.goBack();
  await p.waitForTimeout(800);
  const { task } = (await (await local(p).get(`/tasks/${id}`)).json()) as { task: { title: string; notes: string } };
  same([task.title, task.notes], ['mow both lawns', 'the back one too'], 'the task');
  await local(p).patch(`/tasks/${id}`, { data: { title: 'mow the lawn' } });
});

await check('skipping a repeating task can be taken back', async (p) => {
  const { today } = (await (await local(p).get('/today')).json()) as { today: string };
  const { task } = (await (await local(p).post('/tasks', { data: { title: 'sweep the porch steps', plannedDate: today, repeat: { mode: 'schedule', every: 1, unit: 'week' } } })).json()) as { task: { id: string } };
  const day = async () => ((await (await local(p).get(`/tasks/${task.id}`)).json()) as { task: { plannedDate: string } }).task.plannedDate;
  await p.goto(`${base}/task/${task.id}`);
  await button(p, /Skip/).click();
  await until(p, /^Skipped/);
  if ((await day()) === today) throw new Error('it was not skipped');
  await button(p, 'Undo').click();
  await p.waitForTimeout(800);
  same(await day(), today, 'its day after Undo');
});

await check("a repeating task pulled to today and finished isn't back tomorrow", async (p) => {
  const day = (n: number) => {
    const d = new Date(Date.now() + n * 86_400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const { today } = (await (await local(p).get('/today')).json()) as { today: string };
  const { task } = (await (await local(p).post('/tasks', { data: { title: 'water the ferns', plannedDate: day(2), repeat: { mode: 'schedule', every: 1, unit: 'week' } } })).json()) as {
    task: { id: string };
  };
  await local(p).post(`/tasks/${task.id}/move`, { data: { plannedDate: today } });
  await p.goto(base);
  await tick(p, 'water the ferns').click();
  await until(p, 'Done: water the ferns');
  const { tasks } = (await (await local(p).get('/tasks?limit=1000')).json()) as { tasks: { title: string; plannedDate: string }[] };
  same(tasks.find((t) => t.title === 'water the ferns')?.plannedDate, day(9), 'the next one');
});

await check('a link to a task that has gone says so, with a way back', async (p) => {
  await p.goto(`${base}/task/nope`);
  await until(p, "That task isn't here anymore.");
  await button(p, 'Back').click();
  await p.getByRole('navigation', { name: 'Main' }).waitFor();
});

// ---- the screen -------------------------------------------------------------------------------

await check('nothing runs off the side of a narrow phone, long links included', async (p) => {
  await add(p, `read https://example.com/${'a'.repeat(200)}`);
  await p.setViewportSize({ width: 320, height: 640 });
  try {
    for (const path of ['/', '/backlog', '/calendar', '/stats', '/briefing', '/settings', '/settings/appearance', '/settings/notifications', '/settings/sync', '/settings/ai', '/settings/groups']) {
      await p.goto(`${base}${path}`);
      await p.waitForTimeout(500);
      const over = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      if (over > 0) throw new Error(`${path} is ${over}px too wide`);
    }
  } finally {
    await p.setViewportSize({ width: 390, height: 844 });
  }
});

await check('closing the + card with the keyboard goes back to the button that opened it', async (p) => {
  await p.goto(base);
  await button(p, 'Add a task').focus();
  await p.keyboard.press('Enter');
  await box(p).waitFor();
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Add a task');
});

await check('arrow keys move through a group of choices', async (p) => {
  await p.goto(`${base}/calendar`);
  await p.getByRole('radio', { name: 'Week' }).focus();
  await p.keyboard.press('ArrowRight');
  await p.waitForFunction(() => document.activeElement?.textContent?.includes('Month') && document.activeElement.getAttribute('aria-checked') === 'true');
  await p.keyboard.press('ArrowLeft');
});

// ---- more than one, and none --------------------------------------------------------------------

await check('a second tab says where Amble is open, and takes over when asked', async (p) => {
  const second = await context.newPage();
  await second.goto(base);
  await until(second, 'Amble is open in another tab.');
  await button(second, 'Use it here').click();
  await second.getByRole('heading', { name: /^Here's today|^Good / }).waitFor({ timeout: 10_000 });
  await until(p, 'Amble moved to another tab.');
  await second.close();
  await button(p, 'Use it here').click();
  await p.getByRole('navigation', { name: 'Main' }).waitFor({ timeout: 10_000 });
});

await check('with a server that never answers, Amble still opens, adds and finishes', async (p) => {
  answering = false;
  try {
    const start = Date.now();
    await p.goto(base, { timeout: 15_000 });
    await tick(p, 'mow the lawn').waitFor({ timeout: 10_000 });
    const took = Date.now() - start;
    if (took > 8000) throw new Error(`took ${took} ms to open`);
    await add(p, 'offline errand');
    await tick(p, 'offline errand').click();
    await until(p, 'Done: offline errand');
  } finally {
    answering = true;
  }
});
await context.close();

// ---- a household on a server --------------------------------------------------------------------

const shared = await phone();
page = await shared.newPage();
watch(page);
await joinHousehold(page, server.href.replace(/\/$/, ''), email);

await check('stopping sync asks first, and changing your mind keeps it on', async (p) => {
  await p.goto(`${server.origin}/settings/sync`);
  await button(p, 'Stop syncing on this device').click();
  await until(p, 'Stop syncing on this device?');
  await button(p, 'Cancel').click();
  await p.waitForTimeout(500);
  await button(p, 'Stop syncing on this device').waitFor();
});

await browser.close();
proxy.closeAllConnections();
proxy.close();
finish();
