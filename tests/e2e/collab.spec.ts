import { expect, test, type Browser, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';

const editor = (p: Page) => p.locator('.cm-content');
const status = (p: Page) => p.getByTestId('connection-status');
const preview = (p: Page) => p.getByTestId('preview');

/** The editor's text, line by line, without yCollab's remote-cursor widgets (caret + name label). */
const docText = (p: Page) =>
  p.evaluate(() => {
    const clone = document.querySelector('.cm-content')!.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.cm-ySelectionCaret, .cm-ySelectionInfo, .cm-widgetBuffer').forEach((n) => n.remove());
    return [...clone.querySelectorAll('.cm-line')].map((l) => (l.textContent ?? '').replace(/\u2060/g, '')).join('\n');
  });

/**
 * Real network cut for one context. `context.setOffline(true)` alone does NOT close an
 * already-open WebSocket in Chromium (observed: status stays "connected · synced"), so we also
 * route the WebSocket through Playwright, close it, and refuse reconnects while offline.
 */
async function networkSwitch(context: BrowserContext) {
  let offline = false;
  const live = new Set<WebSocketRoute>();
  await context.routeWebSocket(/\/ws\//, (ws) => {
    if (offline) {
      ws.close();
      return;
    }
    live.add(ws);
    ws.connectToServer();
    ws.onClose(() => live.delete(ws));
  });
  return {
    async set(off: boolean) {
      offline = off;
      await context.setOffline(off);
      if (off) for (const ws of [...live]) await ws.close();
    },
  };
}

async function newDocUrl(page: Page): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: 'New document' }).click();
  await page.waitForURL(/\/d\/[A-Za-z0-9_-]{12}$/);
  await expect(status(page)).toHaveText('connected · synced');
  return page.url();
}

/** Second user: a separate browser context (separate storage), opening the shared URL directly. */
async function openAsOtherUser(browser: Browser, url: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await expect(status(page)).toHaveText('connected · synced');
  return { context, page };
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

test('create a doc; shared URL opens directly in a second context; edits and preview sync in real time', async ({ page, browser }) => {
  const url = await newDocUrl(page);
  const b = await openAsOtherUser(browser, url);

  await typeAtEnd(page, '# Shared Notes\n\nhello from A');
  await expect(editor(b.page)).toContainText('hello from A');
  await expect(preview(b.page).locator('h1')).toHaveText('Shared Notes');

  await typeAtEnd(b.page, '\n\n- item from B');
  await expect(editor(page)).toContainText('item from B');
  await expect(preview(page).locator('li')).toHaveText('item from B');

  expect(await docText(page)).toBe('# Shared Notes\n\nhello from A\n\n- item from B');
  expect(await docText(b.page)).toBe(await docText(page));
  await b.context.close();
});

test('offline user misses edits, keeps editing, and converges on reconnect', async ({ page, browser }) => {
  const url = await newDocUrl(page);
  await typeAtEnd(page, 'base line');
  const context = await browser.newContext();
  const net = await networkSwitch(context);
  const b = { context, page: await context.newPage() };
  await b.page.goto(url);
  await expect(status(b.page)).toHaveText('connected · synced');
  await expect(editor(b.page)).toContainText('base line');

  await net.set(true);
  await expect(status(b.page)).toHaveText('offline', { timeout: 10_000 });

  await typeAtEnd(page, ' [A while B offline]');
  await typeAtEnd(b.page, ' [B offline edit]');
  await b.page.waitForTimeout(300);
  await expect(editor(b.page)).not.toContainText('[A while B offline]');
  await expect(editor(page)).not.toContainText('[B offline edit]');

  await net.set(false);
  await expect(status(b.page)).toHaveText('connected · synced', { timeout: 15_000 });
  for (const p of [page, b.page]) {
    await expect(editor(p)).toContainText('[A while B offline]');
    await expect(editor(p)).toContainText('[B offline edit]');
  }
  expect(await docText(page)).toBe(await docText(b.page));
  await b.context.close();
});

test('unknown document shows Not Found', async ({ page }) => {
  await page.goto('/d/NeverCreated');
  await expect(page.getByRole('heading', { name: 'Document not found' })).toBeVisible();
});

test('preview does not execute injected markup', async ({ page }) => {
  await newDocUrl(page);
  await typeAtEnd(page, '<img src=x onerror=window.__xss=1>\n\n<script>window.__xss=2</script>');
  await expect(preview(page)).toContainText('<img src=x');
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(await preview(page).locator('img, script').count()).toBe(0);
});
