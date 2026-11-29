import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { spawn } from 'node-pty'
import { expect, it } from 'vitest'
import { buildAgentStartupPlan } from './tui-agent-startup'

it.skipIf(process.platform !== 'win32' || !process.env.ORCA_SMOKE_SAN_EXE)(
  'delivers the exact multiline prompt to the official San executable in PowerShell',
  async () => {
    const san = process.env.ORCA_SMOKE_SAN_EXE!
    const root = await mkdtemp(join(tmpdir(), 'orca-san-real-'))
    const prompt = 'Review "this" & that\nTreat $HOME, %PATH%, ` and | as text'
    let acceptPrompt: (data: unknown) => void = () => {}
    const promptReceived = new Promise((resolve) => { acceptPrompt = resolve })
    const server = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/hook') {
        let body = ''
        for await (const chunk of req) { body += String(chunk) }
        acceptPrompt(JSON.parse(body).prompt)
        res.end('{"decision":"block","reason":"Smoke capture complete"}')
      } else {
        res.end('{"data":[]}')
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') { throw new Error('Missing localhost endpoint') }
    const url = `http://127.0.0.1:${addr.port}`
    const config = join(root, '.san')
    let term: ReturnType<typeof spawn> | undefined
    let transcript = ''
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await mkdir(config)
      await writeFile(join(config, 'settings.json'), JSON.stringify({
        theme: 'dark', autoUpdate: false,
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'http', url: `${url}/hook` }] }] }
      }))
      await writeFile(join(config, 'providers.json'), JSON.stringify({
        connections: { custom: { authMethod: 'api_key' } },
        current: { provider: 'custom', modelId: 'smoke', authMethod: 'api_key' },
        customProvider: { id: 'custom', baseURL: `${url}/v1` }
      }))
      const plan = buildAgentStartupPlan({agent: 'san', prompt, cmdOverrides: {}, platform: 'win32', shell: 'powershell'})
      expect(plan?.launchCommand).toBeTruthy()
      expect(plan?.launchCommand).not.toMatch(/[\r\n]/)
      // Run a clean PowerShell in ConPTY with the official San on its PATH.
      const init = `& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${Buffer.from(plan!.launchCommand, 'utf16le').toString('base64')}'))))`
      term = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', init], {
        cwd: root, cols: 110, rows: 32,
        env: { ...process.env, HOME: root, USERPROFILE: root, SAN_CUSTOM_API_KEY: 'localhost-smoke-only', PATH: `${dirname(san)}${delimiter}${process.env.PATH}` }
      })
      term.onData((data) => { transcript = (transcript + data).slice(-6000) })
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`No San prompt received: ${transcript}`)), 25_000) })
      expect(await Promise.race([promptReceived, timeout])).toBe(prompt)
      console.log('Official San v1.25.6 received the exact multiline startup prompt')
    } finally {
      if (timer) { clearTimeout(timer) }
      term?.kill()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      // ConPTY can retain the cwd briefly after shutdown; runner temp is disposable.
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }).catch((error) => {
        if (error?.code !== 'EBUSY') { throw error }
      })
    }
  },
  35_000
)
