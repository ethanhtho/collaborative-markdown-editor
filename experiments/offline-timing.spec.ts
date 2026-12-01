// Slide 5 timing: seconds from B's network going away until B shows "offline".
// Run by experiments/run.sh, with and without patches/no-offline-listeners.patch.
import { expect, test } from '@playwright/test'

test('time until B shows offline', async ({ browser }) => {
  const contextA = await browser.newContext()
  const contextB = await browser.newContext()
  const a = await contextA.newPage()
  const b = await contextB.newPage()
  await a.goto('/')
  await a.getByRole('button', { name: 'New document' }).click()
  await a.waitForURL(/\/d\/[A-Za-z0-9_-]{12}$/)
  await b.goto(a.url())
  const status = b.getByTestId('connection-status')
  await expect(status).toHaveText('connected · synced')

  const start = Date.now()
  await contextB.setOffline(true)
  await expect(status).toHaveText('offline', { timeout: 60_000 })
  console.log(`B showed "offline" after ${((Date.now() - start) / 1000).toFixed(1)} s`)
})
