import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { delimiter, dirname, join } from 'node:path'
import { expect, type Locator } from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import { waitForSessionReady } from '../desktop/renderer-probes/store'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import { getGoldenStubAgentLaunchEnv } from './golden-stub-agent'

const sanExe = process.env.ORCA_SMOKE_SAN_EXE
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
const stubEnv = getGoldenStubAgentLaunchEnv()
const rawNote = '  Review "this" & that\n\nTreat $HOME, %PATH%, ` and | as text  '

// Fire the real handoff before fast local preflight can finish and cancel it.
async function submitWithImmediateHandoff(create: Locator): Promise<void> {
  await create.evaluate((button: HTMLButtonElement) => {
    const timers: Pick<Window, 'setTimeout'> = window
    const schedule = timers.setTimeout
    let handOff: (() => void) | undefined
    timers.setTimeout = (callback, delay, ...args) => {
      const timer = schedule.call(window, callback, delay, ...args)
      if (!handOff && delay === 1_500 && typeof callback === 'function') {
        handOff = () => {
          window.clearTimeout(timer)
          callback(...args)
        }
      }
      return timer
    }
    try {
      // Keep React's delegated click and the timer capture in one synchronous task.
      button.click()
    } finally {
      timers.setTimeout = schedule
    }
    if (!handOff) {
      throw new Error('Create did not schedule the composer handoff')
    }
    handOff()
  })
}

test.describe('Windows San composer recovery', () => {
  test.skip(
    !process.env.CI || process.platform !== 'win32' || !sanExe,
    'Disposable Windows CI smoke; requires the official san.exe in ORCA_SMOKE_SAN_EXE'
  )
  test.use({
    launchEnv: {
      [pathKey]: [sanExe && dirname(sanExe), stubEnv[pathKey]].filter(Boolean).join(delimiter),
      SAN_CUSTOM_API_KEY: 'localhost-smoke-only'
    }
  })

  test('refuses cmd multiline, restores the composer, and retries into San @san-windows-smoke', async ({
    electronApp,
    orcaPage
  }) => {
    // Cold Windows Electron startup and the real San subprocess share this budget.
    test.setTimeout(180_000)
    const submitted: unknown[] = []
    const server = createServer(async (request, response) => {
      response.setHeader('content-type', 'application/json')
      if (request.url === '/hook' && request.method === 'POST') {
        try {
          let body = ''
          for await (const chunk of request) {
            body += String(chunk)
          }
          submitted.push(JSON.parse(body).prompt)
          response.end('{"decision":"block","reason":"Smoke capture complete"}')
        } catch {
          response.writeHead(400).end('{}')
        }
      } else {
        response.end('{"data":[]}')
      }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') {
        throw new Error('Missing San hook address')
      }
      const url = `http://127.0.0.1:${address.port}`
      const home = await electronApp.evaluate(({ app }) => app.getPath('home'))
      const config = join(home, '.san')
      await mkdir(config, { recursive: true })
      await writeFile(
        join(config, 'settings.json'),
        JSON.stringify({
          theme: 'dark',
          autoUpdate: false,
          hooks: { UserPromptSubmit: [{ hooks: [{ type: 'http', url: `${url}/hook` }] }] }
        })
      )
      await writeFile(
        join(config, 'providers.json'),
        JSON.stringify({
          connections: { custom: { authMethod: 'api_key' } },
          current: { provider: 'custom', modelId: 'smoke', authMethod: 'api_key' },
          customProvider: { id: 'custom', baseURL: `${url}/v1` }
        })
      )

      await orcaPage.setViewportSize({ width: 1280, height: 900 })
      await waitForSessionReady(orcaPage)
      await dismissSetupScriptPrompts(orcaPage)
      await orcaPage.evaluate(async () => {
        const store = window.__store!
        await store.getState().updateSettings({
          defaultTuiAgent: 'codex',
          terminalWindowsShell: 'cmd.exe'
        })
        // Seed the typed-only work-item route: ordinary notes are not submitted as startup argv.
        store.getState().openModal('new-workspace-composer', {
          linkedWorkItem: { provider: 'linear', type: 'issue', number: 0, title: 'Smoke', url: '' }
        })
      })

      const dialog = orcaPage.getByRole('dialog', { name: /Create (Workspace|Worktree)/i })
      const picker = dialog.locator('[data-agent-launch-picker-trigger]')
      const advanced = dialog.getByRole('button', { name: 'Advanced', exact: true })
      const note = dialog.getByPlaceholder('Write a note')
      const create = dialog.getByRole('button', { name: 'Create worktree', exact: true })
      await expect(picker).toHaveAccessibleName(/Codex/i)
      await picker.click()
      await orcaPage.getByRole('tab', { name: 'San', exact: true }).click()
      const openTerminal = orcaPage.getByRole('button', { name: 'Open as terminal' })
      if (await openTerminal.isVisible()) {
        await openTerminal.click()
      }
      await expect(picker).toHaveAccessibleName(/\bSan\b/i)
      if ((await advanced.getAttribute('aria-expanded')) === 'false') {
        await advanced.click()
      }
      await note.fill(rawNote)
      await expect(create).toBeEnabled()
      await submitWithImmediateHandoff(create)
      await expect(dialog).toBeHidden()
      await expect(
        orcaPage.getByText(
          'Command Prompt cannot pass a multiline startup prompt. Use PowerShell, or launch the agent without a prompt and paste it after startup.',
          { exact: true }
        )
      ).toBeVisible()
      expect(submitted).toEqual([])
      const reopen = orcaPage.getByRole('button', { name: 'Reopen', exact: true })
      // The hidden Electron viewport can clip the toast's action during its short lifetime.
      await reopen.dispatchEvent('click')
      await expect(picker).toHaveAccessibleName(/\bSan\b/i)
      if ((await advanced.getAttribute('aria-expanded')) === 'false') {
        await advanced.click()
      }
      await expect(note).toHaveValue(rawNote)

      await orcaPage.evaluate(async () => {
        await window.__store!.getState().updateSettings({ terminalWindowsShell: 'powershell.exe' })
      })
      await create.click()
      await expect
        .poll(() => submitted[0], { timeout: 40_000, message: 'San UserPromptSubmit hook' })
        .toBe(rawNote.trim())
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
