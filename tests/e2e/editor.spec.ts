// End-to-end (DESIGN.md 10.2): two browser contexts on the same /d/:id.
import { expect, test, type Page } from '@playwright/test'

const editor = (page: Page) => page.locator('.cm-content')
const connection = (page: Page) => page.getByTestId('connection-status')
const save = (page: Page) => page.getByTestId('save-status')

/** The document text as CodeMirror shows it, without the remote-cursor widgets yCollab draws. */
function shownText(page: Page): Promise<string> {
  return page.evaluate(() =>
    [...document.querySelectorAll('.cm-content .cm-line')]
      .map((line) => {
        const copy = line.cloneNode(true) as HTMLElement
        copy.querySelectorAll('.cm-ySelectionCaret, .cm-widgetBuffer').forEach((el) => el.remove())
        return copy.textContent
      })
      .join('\n')
  )
}

async function typeAtEnd(page: Page, text: string): Promise<void> {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(text)
}

test('two contexts edit one document, go offline, and converge', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const a = await contextA.newPage()
  const b = await contextB.newPage()

  // Create through the landing page; B opens the shared link by direct navigation.
  await a.goto('/')
  await a.getByRole('button', { name: 'New document' }).click()
  await a.waitForURL(/\/d\/[A-Za-z0-9_-]{12}$/)
  await b.goto(a.url())
  for (const page of [a, b]) {
    await expect(connection(page)).toHaveText('connected · synced')
    await expect(save(page)).toHaveText('saved')
  }

  // Real-time: typing in A appears in B's editor and preview.
  await typeAtEnd(a, '# Hello from A')
  await expect(editor(b)).toContainText('# Hello from A')
  await expect(b.getByTestId('preview').locator('h1')).toHaveText('Hello from A')
  await expect(a.getByTestId('preview').locator('h1')).toHaveText('Hello from A')
  for (const page of [a, b]) await expect(save(page)).toHaveText('saved')

  // B goes offline. Both keep editing.
  await contextB.setOffline(true)
  await expect(connection(b)).toHaveText('offline')
  await typeAtEnd(a, '\n\nonline edit by A')
  await a.keyboard.press('ControlOrMeta+Home')
  await typeAtEnd(b, '\n\noffline edit by B')
  await expect(save(b)).toHaveText('unsaved changes')
  await expect(save(a)).toHaveText('saved')
  await expect(editor(a)).not.toContainText('offline edit by B')
  await expect(editor(b)).not.toContainText('online edit by A')

  // Back online: both converge and B's offline edit becomes saved.
  await contextB.setOffline(false)
  await expect(connection(b)).toHaveText('connected · synced', { timeout: 20_000 })
  for (const page of [a, b]) {
    await expect(editor(page)).toContainText('# Hello from A')
    await expect(editor(page)).toContainText('online edit by A')
    await expect(editor(page)).toContainText('offline edit by B')
    await expect(save(page)).toHaveText('saved')
  }
  expect(await shownText(a)).toBe(await shownText(b))

  // A reload gets the same text back from the server.
  const before = await shownText(a)
  await a.reload()
  await expect(connection(a)).toHaveText('connected · synced')
  await expect(editor(a)).toContainText('offline edit by B')
  expect(await shownText(a)).toBe(before)
  expect(before).toContain('# Hello from A')
})

test('an unknown document id shows the not-found page', async ({ page }) => {
  await page.goto('/d/neverCreated')
  await expect(page.getByRole('heading', { name: 'Document not found' })).toBeVisible()
})

test('the preview does not execute markup from the document', async ({ page }) => {
  let dialogs = 0
  page.on('dialog', (dialog) => {
    dialogs++
    void dialog.dismiss()
  })
  await page.goto('/')
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(connection(page)).toHaveText('connected · synced')
  await typeAtEnd(page, '<img src=x onerror=alert(1)> <script>alert(2)</script> **safe**')
  await expect(page.getByTestId('preview').locator('strong')).toHaveText('safe')
  expect(await page.getByTestId('preview').locator('img, script').count()).toBe(0)
  expect(dialogs).toBe(0)
})

test('Download .md saves the current text as a Markdown file named after the first heading', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(connection(page)).toHaveText('connected · synced')
  await typeAtEnd(page, '# Demo notes\nfirst line\n')

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download .md' }).click()])
  expect(download.suggestedFilename()).toBe('demo-notes.md')
  const content = await (await download.createReadStream()).toArray()
  expect(Buffer.concat(content).toString('utf8')).toBe('# Demo notes\nfirst line\n')
})

test('History steps through the saved log without changing the document', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'New document' }).click()
  await expect(connection(page)).toHaveText('connected · synced')
  await typeAtEnd(page, '# History\nfirst')
  await expect(save(page)).toHaveText('saved')

  await page.getByRole('button', { name: 'History', exact: true }).click()
  const position = page.getByTestId('history-position')
  await expect(position).toHaveText(/^Record (\d+) of \1$/)
  await expect(page.getByTestId('history-text').locator('h1')).toHaveText('History')

  const slider = page.getByRole('slider', { name: 'History position' })
  await slider.focus()
  await page.keyboard.press('Home')
  await expect(position).toHaveText(/^Record 0 of \d+$/)
  await expect(page.getByTestId('history-empty')).toBeVisible()

  await page.getByRole('button', { name: 'Latest' }).click()
  await page.getByRole('button', { name: 'Source' }).click()
  await expect(position).toHaveText(/^Record (\d+) of \1$/)
  await expect(page.getByTestId('history-text')).toHaveText(/^# History\s+first$/)

  await page.getByRole('button', { name: 'Close history' }).click()
  await expect(page.getByTestId('preview').locator('h1')).toHaveText('History')
  expect(await shownText(page)).toBe('# History\nfirst')
})

test('Restore replaces the document with an earlier version, for everyone and on disk', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage()
  const b = await (await browser.newContext()).newPage()
  await a.goto('/')
  await a.getByRole('button', { name: 'New document' }).click()
  await expect(connection(a)).toHaveText('connected · synced')
  await b.goto(a.url())
  await expect(connection(b)).toHaveText('connected · synced')

  await typeAtEnd(a, 'first')
  await expect(save(a)).toHaveText('saved')
  // How many records hold "first".
  await a.getByRole('button', { name: 'History', exact: true }).click()
  const position = a.getByTestId('history-position')
  await expect(position).toHaveText(/^Record (\d+) of \1$/)
  const firstRecords = Number(/of (\d+)/.exec((await position.textContent()) ?? '')![1])
  await a.getByRole('button', { name: 'Close history' }).click()

  await typeAtEnd(a, ' second')
  await expect(save(a)).toHaveText('saved')
  await expect.poll(() => shownText(b)).toBe('first second')

  await a.getByRole('button', { name: 'History', exact: true }).click()
  const restoreButton = a.getByRole('button', { name: 'Restore this version' })
  await expect(position).toHaveText(/^Record (\d+) of \1$/)
  await expect(restoreButton).toBeDisabled() // the latest record is the current document
  await a.getByRole('slider', { name: 'History position' }).focus()
  await a.keyboard.press('Home')
  for (let i = 0; i < firstRecords; i++) await a.keyboard.press('ArrowRight')
  await expect(position).toHaveText(new RegExp(`^Record ${firstRecords} of \\d+$`))
  await a.getByRole('button', { name: 'Source' }).click()
  await expect(a.getByTestId('history-text')).toHaveText('first')

  a.once('dialog', (dialog) => dialog.accept())
  await restoreButton.click()

  // History closes, and both windows show the restored version.
  await expect(a.getByTestId('preview')).toHaveText('first')
  await expect.poll(() => shownText(a)).toBe('first')
  await expect.poll(() => shownText(b)).toBe('first')
  await expect(save(a)).toHaveText('saved')
  // It is on the server: a reload loads it from there.
  await b.reload()
  await expect(connection(b)).toHaveText('connected · synced')
  await expect.poll(() => shownText(b)).toBe('first')
})
