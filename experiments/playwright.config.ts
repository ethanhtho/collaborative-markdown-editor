// Same server setup as ../playwright.config.ts, but runs the timing experiment in this folder.
import base from '../playwright.config'
import { defineConfig } from '@playwright/test'

export default defineConfig({ ...base, testDir: '.', timeout: 120_000 })
