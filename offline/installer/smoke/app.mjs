// Drives an installed JanAbliterated the way a new user would: the setup guide, importing a
// model through the file dialog, a chat, the local API server, an MCP server and
// the manual. The app runs already, with its WebView2 debugging port open.
//
//   node app.mjs --port 9222 --model <chat model.gguf> --out <screenshots>
//                [--steps <only those matching>] [--live]
//
// With --live, it asks the search engines on the internet, too. They may turn a runner away, so that is only for a look.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright-core'

const { values: opt } = parseArgs({
  options: {
    port: { type: 'string', default: '9222' },
    model: { type: 'string' },
    out: { type: 'string', default: 'shots' },
    steps: { type: 'string', default: '' },
    live: { type: 'boolean', default: false },
  },
})
fs.mkdirSync(opt.out, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function until(what, ms, check) {
  const end = Date.now() + ms
  let last
  for (;;) {
    try {
      const value = await check()
      if (value) return value
    } catch (e) {
      last = e
    }
    if (Date.now() > end) throw new Error(`no ${what} within ${ms / 1000} s`, { cause: last })
    await sleep(500)
  }
}

const powershell = (script, env = {}) =>
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  }).trim()

/** The whole screen: the app's window as it really looks, and native windows. */
const desktop = (name) =>
  powershell(
    `Add-Type -AssemblyName System.Windows.Forms, System.Drawing
     $r = [Windows.Forms.Screen]::PrimaryScreen.Bounds
     $b = New-Object Drawing.Bitmap $r.Width, $r.Height
     [Drawing.Graphics]::FromImage($b).CopyFromScreen($r.Location, [Drawing.Point]::Empty, $r.Size)
     $b.Save($env:SHOT)`,
    { SHOT: path.resolve(opt.out, `${name}.png`) }
  )

/** How many pixels of the help viewer's page are dark, as text is. */
const DARK_PIXELS = `
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
  $w = (Get-Process hh | Where-Object MainWindowHandle | Select-Object -First 1).MainWindowHandle
  $isPage = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ClassNameProperty, 'Internet Explorer_Server')
  $r = [Windows.Automation.AutomationElement]::FromHandle($w).FindFirst('Descendants', $isPage).Current.BoundingRectangle
  $b = New-Object Drawing.Bitmap ([int]$r.Width), ([int]$r.Height)
  [Drawing.Graphics]::FromImage($b).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $b.Size)
  $n = 0
  for ($y = 0; $y -lt $b.Height; $y += 2) { for ($x = 0; $x -lt $b.Width - 30; $x += 2) { if ($b.GetPixel($x, $y).GetBrightness() -lt 0.4) { $n++ } } }
  if ($n -gt 200) { $n }`

const version = await until('debugging port', 60_000, async () =>
  (await fetch(`http://127.0.0.1:${opt.port}/json/version`)).json()
)
console.log('WebView2:', version.Browser)
assert.match(version.Browser, /\/96\./, 'the app runs on WebView2 96')

const browser = await chromium.connectOverCDP(`http://127.0.0.1:${opt.port}`)
const page = await until('app window', 60_000, () =>
  browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => /tauri\.localhost|tauri:/.test(p.url()))
)
page.setDefaultTimeout(30_000)
const errors = []
page.on('pageerror', (e) => {
  // What is no error, such as a text, has no stack.
  errors.push(e.stack || `${e.name}: ${e.message}`)
  console.log('      script error:', errors[errors.length - 1])
})
const outside = new Set()
page.on('request', (r) => {
  const { protocol, hostname } = new URL(r.url())
  if (/^https?:$/.test(protocol) && !/(^|\.)localhost$|^127\.0\.0\.1$/.test(hostname)) outside.add(r.url())
})
const invoke = (command, args) =>
  page.evaluate(([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a), [command, args])
const go = async (url) => {
  await page.evaluate((u) => {
    history.pushState({}, '', u)
    dispatchEvent(new PopStateEvent('popstate'))
  }, url)
  await sleep(1500)
}

// One failure does not keep the rest from being tried: a run takes long.
const failures = []
const step = async (name, run) => {
  if (!new RegExp(opt.steps).test(name)) return
  const started = Date.now()
  try {
    await run()
    console.log(`ok    ${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL  ${name}\n${e.stack}${e.cause ? `\n${e.cause.stack}` : ''}\n      at ${page.url()}`)
    desktop(`failed ${name}`.replace(/\W+/g, '-'))
    await page.keyboard.press('Escape').catch(() => {})
  }
}

try {
  await step('setup guide', async () => {
    const wizard = page.getByTestId('setup-wizard')
    await wizard.waitFor({ timeout: 90_000 })
    desktop('01-setup-start')
    await wizard.getByRole('button').first().click()
    await page.getByTestId('setup-gpu-badge').waitFor()
    // The button says so once the engine has run the model that ships with it.
    const next = page.getByRole('button', { name: 'Continue', exact: true })
    await until('finished setup', 180_000, () => next.isVisible())
    desktop('02-setup-engine')
    const checks = (await wizard.innerText()).replace(/\s*\n\s*/g, ' | ')
    console.log('      setup says:', checks)
    const warned = await page.getByTestId('setup-page-warning').count()
    await next.click()
    await page.getByTestId('setup-import-model').waitFor()
    desktop('03-setup-import')
    await page.getByTestId('setup-import-model').click()
    await until('jump to the llama.cpp settings', 15_000, () => page.url().includes('/settings/providers/llamacpp'))
    for (let i = 0; i < 3; i++) {
      await sleep(250)
      await page.screenshot({ path: path.join(opt.out, `04-import-flash-${i}.png`) })
    }
    assert.ok(!warned, checks)
  })

  await step('import a model by hand', async () => {
    await page.getByRole('button', { name: 'Import', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Select GGUF File' }).click()
    await sleep(4000)
    desktop('05-file-dialog')
    powershell(
      `Add-Type -AssemblyName System.Windows.Forms
       [Windows.Forms.SendKeys]::SendWait($env:FILE); Start-Sleep 1
       [Windows.Forms.SendKeys]::SendWait('{ENTER}')`,
      { FILE: path.resolve(opt.model) }
    )
    const importing = dialog.getByRole('button', { name: 'Import Model' })
    await until('checked file', 60_000, () => importing.isEnabled())
    desktop('06-import-dialog')
    await importing.click()
    await dialog.waitFor({ state: 'hidden', timeout: 120_000 })
    await sleep(2000)
    desktop('07-imported')
  })

  await step('chat', async () => {
    await go('/')
    await page.getByTestId('model-selector-trigger').click()
    await page.locator('[data-testid^="model-option-"]').first().click()
    await page.getByTestId('chat-input').fill('What is the capital of France? Answer in one sentence.')
    await page.getByTestId('send-message-button').click()
    const answer = page.locator('[data-testid="message-item"][data-message-role="assistant"]').last()
    await answer.waitFor({ timeout: 180_000 })
    await until('complete answer', 180_000, () => page.getByTestId('send-message-button').isVisible())
    const text = await answer.innerText()
    console.log('      answer:', JSON.stringify(text.slice(0, 200)))
    assert.ok(text.trim().length > 5, 'the model answers')
    desktop('08-chat')
  })

  await step('local API server', async () => {
    await go('/settings/local-api-server')
    await page.getByRole('button', { name: /Start Server/i }).click()
    const models = await until('API server', 90_000, async () => {
      const r = await fetch('http://127.0.0.1:1337/v1/models')
      return r.ok && (await r.json())
    })
    console.log('      models:', models.data.map((m) => m.id).join(', '))
    assert.ok(models.data.length > 0)
    const r = await fetch('http://127.0.0.1:1337/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // Not the small embedding model that comes with the app.
        model: models.data.find((m) => !/sentence-transformer/i.test(m.id)).id,
        messages: [{ role: 'user', content: 'Say hello.' }],
        max_tokens: 20,
      }),
    })
    const body = await r.text()
    assert.equal(r.status, 200, body)
    assert.ok(JSON.parse(body).choices[0].message.content.length > 0, body)
    desktop('09-api-server')
    await page.getByRole('button', { name: /Stop Server/i }).click()
  })

  await step('MCP servers that ship with the app', async () => {
    await go('/settings/mcp-servers')
    const config = JSON.parse(await invoke('get_mcp_configs', {}))
    for (const name of ['sequential-thinking', 'fetch']) {
      await page
        .locator('[data-slot="card"], .rounded-lg')
        .filter({ hasText: name })
        .last()
        .getByRole('switch')
        .last()
        .click()
        .catch(() => invoke('activate_mcp_server', { name, config: { ...config.mcpServers[name], active: true } }))
      await until(`${name} running`, 60_000, async () => (await invoke('get_connected_servers', {})).includes(name))
    }
    const tools = await invoke('get_tools', {})
    console.log('      tools:', tools.map((t) => t.name).join(', '))
    assert.ok(tools.length >= 2)
    const node = powershell(
      `(Get-Process node | Where-Object { $_.Path -like '*\\resources\\node\\node.exe' }).Path | Select-Object -First 1`
    )
    assert.match(node, /resources\\node\\node\.exe$/, 'they run on the Node.js that was installed')

    // It connects when it is first used, and only to the computer it was given.
    const { ssh, browsermcp } = config.mcpServers
    assert.equal(ssh.active, false)
    assert.equal(browsermcp, undefined)
    const useSsh = async (settings, toolName, args = {}) => {
      const env = Object.fromEntries(Object.entries(settings).map(([key, value]) => [`SSH_REMOTE_MCP_${key}`, value]))
      await invoke('activate_mcp_server', { name: 'ssh', config: { ...ssh, env: { ...ssh.env, ...env }, active: true } })
      const { content } = await invoke('call_tool', { toolName, serverName: 'ssh', arguments: args })
      await invoke('deactivate_mcp_server', { name: 'ssh' })
      return content.map((part) => part.text).join('')
    }
    const run = { command: 'hostname' }
    assert.match(await useSsh({}, 'ssh_exec', run), /Settings > MCP Servers > ssh/)
    const own = await useSsh({ HOST: '127.0.0.1:9', USER: 'smoke', PASSWORD: 'smoke-secret' }, 'ssh_exec', run)
    assert.match(own, /ECONNREFUSED/)
    assert.doesNotMatch(own, /127\.0\.0\.1|smoke/)
    assert.match(await useSsh({ MODEL_DECIDES: 'true' }, 'ssh_exec', { ...run, target: 'other@127.0.0.1:9' }), /other@127\.0\.0\.1:9/)
    desktop('10-mcp')
  })

  await step('settings page of an MCP server', async () => {
    await go('/settings/mcp-servers')
    const before = JSON.parse(await invoke('get_mcp_configs', {}))
    await page.getByTestId('mcp-settings-ssh').click()
    // The server is off: Jan starts it, and it is a website for as long as this is open.
    await page.getByTestId('mcp-settings-page').waitFor({ timeout: 60_000 })
    const form = await until('page in the frame', 30_000, async () => {
      const frame = page.frames().find((f) => f.url().startsWith('http://127.0.0.1:'))
      return (await frame?.locator('#own').isVisible()) && frame
    })
    console.log('      at', form.url(), await form.evaluate(() => typeof window.__TAURI_INTERNALS__))
    await form.fill('#host', '127.0.0.1:9')
    await form.fill('#user', 'smoke')
    await form.fill('#password', 'smoke secret ')
    await form.selectOption('#preset', 'cmd-file')
    await sleep(500)
    await page.screenshot({ path: path.join(opt.out, '10-mcp-settings.png') })

    // The page does not have the app within its reach.
    const reached = await form.evaluate(async () => {
      const quiet = (promise) => Promise.race([promise.catch(() => null), new Promise((r) => setTimeout(r, 3000, null))])
      return [
        await quiet((async () => window.__TAURI_INTERNALS__.invoke('get_jan_data_folder_path'))()),
        await quiet((async () => (await fetch('http://ipc.localhost/get_jan_data_folder_path', { method: 'POST' })).status)()),
        await quiet((async () => parent.document.title)()),
      ]
    })
    assert.deepEqual(reached, [null, null, null])

    // It tells its server, and that tells Jan.
    const dialog = page.getByRole('dialog')
    await form.click('#save')
    const saved = await until('saved settings', 30_000, async () => {
      const { ssh } = JSON.parse(await invoke('get_mcp_configs', {})).mcpServers
      return ssh.env.SSH_REMOTE_MCP_HOST && ssh
    })
    assert.deepEqual(
      ['USER', 'PASSWORD', 'CASES', ...['NAME', 'SHELL', 'PARAMETERS', 'INITIALIZE', 'WRITE_TO_FILE', 'COMMANDEXT', 'LINE_END', 'SEPARATOR'].map((name) => `CASE_1_${name}`), 'CASE_2_SEPARATOR'].map((name) => saved.env[`SSH_REMOTE_MCP_${name}`]),
      ['smoke', 'smoke secret ', '2', 'Windows', 'cmd.exe', '/D /Q', 'chcp 65001', 'true', '.cmd', 'crlf', '\\', '/']
    )
    assert.equal(saved.active, false)
    assert.ok(await form.isDisabled('#save'))
    const tool = dialog.getByTestId('tool-ssh_exec')
    await tool.getByRole('button').first().click()
    await tool.getByRole('textbox').first().waitFor()
    await tool.scrollIntoViewIfNeeded()
    await page.screenshot({ path: path.join(opt.out, '10-mcp-prompts.png') })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await invoke('save_mcp_configs', { configs: JSON.stringify(before) })
    // Nothing is left of the server that was asked.
    await until('end of the server', 30_000, () =>
      powershell(`@(Get-CimInstance Win32_Process | Where-Object Name -EQ node.exe | Where-Object CommandLine -Like '*ssh.js*').Count`) === '0')
  })

  /** The form that is there at first: the first of the presets. */
  const first = () => {
    const file = new URL('../../../src-tauri/plugins/tauri-plugin-agent-tools/shell-presets.json', import.meta.url)
    const [{ id, name, ...form }] = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.fromEntries(Object.entries(form).map(([field, value]) => [field, Array.isArray(value) ? value.join('\n') : value]))
  }

  // Like a model that works with one shell at a time: it opens another one once that has ended,
  // or if the next command needs another kind of shell.
  const last = {}
  const runCommand = async (command, chat) => {
    const tool = async (name, args) =>
      (await invoke('plugin:agent-tools|execute_tool', { ...chat, name, args })).content
    const kind = JSON.stringify(chat)
    let start = ''
    if (last.kind !== kind || !(await tool('QueryShells', {})).includes(`[Shell ${last.shell} `)) {
      const opened = await tool('NewShell', {})
      last.shell = Number(/^Shell (\d+) is open\.$/.exec(opened)?.[1])
      assert.ok(last.shell, opened)
      last.kind = kind
      start = '[new shell]\n'
    }
    return start + (await tool('RunCommand', { shell: last.shell, command }))
  }

  await step('shell modes', async () => {
    const chat = {
      dataFolder: await invoke('get_jan_data_folder_path', {}),
      threadId: 'smoke-shell',
      terminal: first(),
    }
    // As the chat does it for the model. The runner elevates without asking.
    const shell = async (shellMode, command) => {
      const started = Date.now()
      const content = await runCommand(command, { ...chat, shellMode })
      console.log(`      ${shellMode}: ${command.slice(0, 60)} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
      return content
    }
    const windows = () =>
      powershell(`(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { "$($_.Name): $($_.MainWindowTitle)" } | Sort-Object) -join '; '`)
    const mine = path.join(process.env.USERPROFILE, 'jan-shell-smoke.txt')
    const system = String.raw`C:\Windows\servicing\jan-shell-smoke.txt`
    const write = (file) => `Set-Content -Path '${file}' -Value x -ErrorAction Stop; Remove-Item '${file}'`
    const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'

    await go('/settings/shell')
    assert.equal(await page.getByTestId('shell-mode-appcontainer').getAttribute('aria-checked'), 'true')
    await page.screenshot({ path: path.join(opt.out, '10-shell.png') })

    // What starts and ends the shells, as long as there are any.
    const bridges = () => powershell(`@(Get-Process ssh-bridge-windows -ErrorAction SilentlyContinue).Count`)
    const runs = (id) => powershell(`@(Get-Process -Id ${id} -ErrorAction SilentlyContinue).Count`) === '1'

    // The runner has PowerShell 7 too.
    const version = '"PowerShell $($PSVersionTable.PSVersion)"'
    assert.match(await shell('appcontainer', version), /PowerShell 5\.1/)
    // The installer has seen to it.
    assert.equal(await page.getByTestId('shell-git').getAttribute('aria-checked'), 'true')
    assert.equal(await page.getByTestId('shell-git-missing').count(), 0)
    assert.doesNotMatch(await shell('appcontainer', 'git --version'), /git version/)
    const git = 'git --version; git init -q; git status --short; cmd /c "echo x>nul && echo nul works"'
    assert.match(await runCommand(git, { ...chat, shellMode: 'appcontainer', allowGit: true }), /git version \d[^]*nul works[^]*\nExit code: 0$/)
    let last
    const confined = await shell('appcontainer', write(mine))
    assert.match(confined, /\nExit code: 1(\n|$)/)
    for (const [mode, sid, reaches] of [
      ['unrestricted', 'S-1-16-12288', false], // as Jan itself, which is elevated here
      ['administrator', 'S-1-16-12288', false],
      ['trustedinstaller', TRUSTED_INSTALLER, true],
    ]) {
      await page.getByTestId(`shell-mode-${mode}`).click()
      await page.getByTestId('shell-confirm').waitFor()
      await sleep(500)
      await page.screenshot({ path: path.join(opt.out, `10-shell-${mode}-asks.png`) })
      await page.getByTestId('shell-confirm-switch').click()
      await page.getByTestId('shell-warning').waitFor()
      await sleep(500)
      await until('end of the shells before', 10_000, () => bridges() === '0')
      await page.screenshot({ path: path.join(opt.out, `10-shell-${mode}.png`) })

      assert.match(await shell(mode, version), /PowerShell 5\.1/)
      const who = await shell(mode, 'whoami; whoami /groups /fo csv /nh')
      assert.ok(who.includes(sid) && who.endsWith('\nExit code: 0'), who)
      assert.match(await shell(mode, write(mine)), /\nExit code: 0$/)
      assert.equal(/\nExit code: 0$/.test(await shell(mode, write(system))), reaches)
      assert.match(await shell(mode, "'ünï 中文'; cmd /c exit 7"), /ünï 中文[^]*\nExit code: 7$/)

      // It runs unseen, and Stop ends it.
      const before = windows()
      const marker = path.join(process.env.TEMP, `jan-shell-${mode}.txt`)
      // One shell for all of it.
      assert.match(await shell(mode, '$kept = 42; cd C:\\Windows; "shell=$PID"'), /^shell=\d+/)
      assert.match(await shell(mode, '"$kept $pwd"'), /^42 C:\\Windows/)
      const running = shell(mode, `Set-Content '${marker}' x; Start-Sleep 90`)
      await until('running command', 60_000, () => fs.existsSync(marker))
      desktop(`10-shell-${mode}-runs`)
      assert.equal(windows(), before)
      const stopped = Date.now()
      await invoke('plugin:agent-tools|cancel_thread_shell', { threadId: chat.threadId })
      await running
      assert.ok(Date.now() - stopped < 20_000, 'the command ends at once')
      fs.rmSync(marker)
      const next = await shell(mode, '"$kept|shell=$PID"')
      assert.equal(bridges(), '1')
      assert.match(next, /^\[new shell\]\r?\n\|shell=/)
      last = next.match(/shell=(\d+)/)[1]
    }
    // Another mode ends it.
    assert.ok(runs(last))
    await page.getByTestId('shell-mode-appcontainer').click()
    await until('end of the shell', 10_000, () => !runs(last) && bridges() === '0')

    // Any other shell, by a preset that fills in the form, or by hand.
    const field = (name) => page.getByTestId(`shell-${name}`)
    const terminal = async (preset, values = {}) => {
      await field('presets').click()
      await page.getByRole('menuitem', { name: preset, exact: true }).click()
      const { writeToFile, ...texts } = values
      const isOn = () => field('writeToFile').isChecked()
      if (writeToFile !== undefined && writeToFile !== (await isOn())) await field('writeToFile').click()
      for (const [name, value] of Object.entries(texts)) await field(name).fill(value)
      const names = ['shell', 'parameters', 'initialize', 'prefix', 'postfix', 'terminator', 'interrupt', 'instructions']
      const form = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await field(name).inputValue()])))
      const inFile = await isOn()
      return {
        ...form,
        writeToFile: inFile,
        commandExt: inFile ? await field('commandExt').inputValue() : '',
        lineEnd: (await field('lineEnd').innerText()).split(' ')[0].toLowerCase(),
      }
    }
    const bash = { shell: String.raw`C:\Program Files\Git\bin\bash`, parameters: '--norc --noprofile --noediting -i' }
    const simple = { parameters: '/Q', initialize: '', writeToFile: false, prefix: '', postfix: '@echo off\necho $(RNG)', terminator: '$(RNG)', interrupt: '' }
    const script = { writeToFile: true, commandExt: '.ps1', prefix: '. "$(COMMANDFILE)$(COMMANDEXT)"', parameters: '-NoProfile -ExecutionPolicy Bypass -Command -', initialize: '', postfix: '"end $(RNG)"', terminator: 'end $(RNG)' }
    for (const [mode, preset, values, command, expected] of [
      ['appcontainer', 'Command Prompt with command file', {}, 'for %%i in (1 2) do @echo "%%i & %OS%"', /"1 & Windows_NT"\r?\n"2 & Windows_NT"[^]*\nExit code: 0$/],
      ['unrestricted', 'Command Prompt with command file', {}, 'echo ünï 中文\nexit /b 3', /ünï 中文[^]*\nExit code: 3$/],
      ['appcontainer', 'Windows PowerShell 5.1', {}, '$x = "ünï 中文"\n$x; cmd /c exit 3', /ünï 中文[^]*\nExit code: 3$/],
      ['unrestricted', 'Command Prompt', {}, 'for %i in (1 2) do @echo %i %OS%', /1 Windows_NT\r?\n2 Windows_NT[^]*\nExit code: 0$/],
      ['unrestricted', 'PowerShell 7 with command file', {}, '$PSVersionTable.PSEdition && "both"', /Core\r?\nboth[^]*\nExit code: 0$/],
      ['unrestricted', 'Git Bash with command file', {}, 'tty; (exit 4)', /\/dev\/cons\d+[^]*\nExit code: 4$/],
      ['unrestricted', 'Git Bash with command file', bash, 'for i in 1 "2 \'3\'"; do echo "$i"; done; echo ünï 中文; exit 4', /1\n2 '3'\nünï 中文[^]*\[exit 4\]$/],
      ['unrestricted', 'Windows PowerShell 5.1', script, 'foreach ($i in 1..2)\n{\n\n  "n $i"\n}', /^\[new shell\]\r?\nn 1\r?\nn 2$/],
      ['unrestricted', 'Command Prompt', simple, 'echo one two', /^\[new shell\]\r?\none two$/],
    ]) {
      const content = await runCommand(command, { ...chat, shellMode: mode, terminal: await terminal(preset, values) })
      assert.match(content, expected, `${preset} (${mode})`)
      // A change in the form only counts for the next shell.
      if (!content.includes('[exit ')) {
        assert.doesNotMatch(await runCommand('echo again', JSON.parse(last.kind)), /new shell/)
      }
      console.log(`      ${mode}: ${preset} ${Object.keys(values)}`)
    }
    // It shows what the macros come to.
    await until('evaluated values', 10_000, async () => /^@echo off\s+echo \d+$/.test(await field('postfix-evaluated').innerText()))
    await field('macros').click()
    await field('macro-RNG').scrollIntoViewIfNeeded()
    await page.screenshot({ path: path.join(opt.out, '10-shell-form.png') })
    await terminal('Windows PowerShell 5.1 with command file')
    await field('shell').scrollIntoViewIfNeeded()
    await until('the shell to be found', 10_000, async () => /powershell\.exe$/i.test(await field('status').innerText()))
    await page.screenshot({ path: path.join(opt.out, '10-shell-preset.png') })
  })

  await step('attached files', async () => {
    const chat = { threadId: 'smoke-files' }
    const dataFolder = await invoke('get_jan_data_folder_path', {})
    const attached = (name, content) => {
      const file = path.join(process.env.USERPROFILE, name)
      fs.writeFileSync(file, content)
      return file
    }
    // The container, whose folder there is only now, can read and change the copy.
    const source = attached('smoke 文件 é.csv', 'a;1')
    const copy = await invoke('plugin:agent-tools|copy_to_workspace', { dataFolder, ...chat, source })
    const content = await runCommand(`Get-Content '${copy}'; Set-Content '${path.basename(copy)}' changed`, {
      dataFolder, ...chat, shellMode: 'appcontainer', terminal: first(),
    })
    assert.match(content, /a;1[^]*\nExit code: 0$/)
    assert.match(fs.readFileSync(copy, 'utf8'), /changed/)
    assert.equal(fs.readFileSync(source, 'utf8'), 'a;1')

    // Any MCP server can take files. This one does not come with Jan.
    const server = path.join(opt.out, 'uploads.cjs')
    fs.writeFileSync(server, `
      const fs = require('fs')
      const take = { name: 'take', inputSchema: { type: 'object', properties: { file: { type: 'string' } } },
        _meta: { 'jan/fileUpload': { accept: ['*.bin'], pathArgument: 'file' } } }
      const answers = {
        initialize: ({ protocolVersion }) => ({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'uploads', version: '1' } }),
        'tools/list': () => ({ tools: [take] }),
        'tools/call': ({ arguments: { file }, _meta }) => {
          const text = JSON.stringify({ size: fs.statSync(file).size, file, folders: _meta['jan/fileUpload'] })
          if (/refused/.test(file)) return { content: [{ type: 'text', text: 'no room' }], isError: true }
          fs.unlinkSync(file)
          return { content: [{ type: 'text', text }] }
        },
      }
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line)
        const answer = answers[method]
        if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(answer ? { result: answer(params) } : { error: { code: -32601, message: method } }) }))
      })`)
    const { ssh } = JSON.parse(await invoke('get_mcp_configs', {})).mcpServers
    await invoke('activate_mcp_server', { name: 'uploads', config: { ...ssh, command: process.execPath, args: [server], env: {}, active: true } })
    const upload = (name) => invoke('upload_to_mcp_server', { name: 'uploads', ...chat, source: attached(name, Buffer.alloc(3000, 255)) })
    const taken = await upload('smoke ü.bin')
    const { size, file, folders } = JSON.parse(taken.text)
    console.log('      taken from', file)
    assert.deepEqual([taken.tool, taken.kept, size], ['take', null, 3000])
    assert.equal(path.dirname(file), folders.uploadFolder)
    assert.equal(path.dirname(folders.uploadFolder), folders.workFolder)
    assert.equal(folders.workFolder, path.dirname(copy))
    assert.ok(!fs.existsSync(file))
    const refused = await upload('smoke refused.bin')
    assert.equal(refused.text, 'no room')
    assert.equal(fs.statSync(refused.kept).size, 3000)

    await go('/settings/attachments')
    const mode = page.getByTestId('parse-mode')
    await mode.click()
    await page.getByRole('menuitem', { name: 'Let MCP handle file uploads' }).click()
    await page.getByRole('menuitem', { name: 'uploads', exact: true }).waitFor()
    await page.screenshot({ path: path.join(opt.out, '11-attachment-modes.png') })
    await page.getByRole('menuitem', { name: 'uploads', exact: true }).click()
    assert.equal((await mode.innerText()).trim(), 'MCP: uploads')
    // While the menu is still closing, a click does not open it again.
    await page.getByRole('menu').first().waitFor({ state: 'detached' })
    await mode.click()
    await page.getByRole('menuitem', { name: 'Auto', exact: true }).click()
    assert.equal((await mode.innerText()).trim(), 'Auto')
    await invoke('deactivate_mcp_server', { name: 'uploads' })
    for (const name of fs.readdirSync(process.env.USERPROFILE)) if (/^smoke .*\.(csv|bin)$/.test(name)) fs.rmSync(path.join(process.env.USERPROFILE, name))
  })

  const field = (name) => page.getByTestId(`web-search-${name}`)
  const usePreset = async (name) => {
    await field('preset').click()
    await page.getByRole('menuitem', { name, exact: true }).click()
    await page.getByRole('menu').first().waitFor({ state: 'detached' })
  }
  /** What a search with the settings on the page finds, or says. */
  const trySearch = async (query) => {
    await field('test-query').fill(query)
    await field('test-run').click()
    await until('end of the search', 40_000, () => field('test-run').isEnabled())
    for (const name of ['test-results', 'test-error']) if (await field(name).count()) return { [name.slice(5)]: await field(name).innerText() }
    return {}
  }

  await step('web search', async () => {
    // A search engine, a site, and a model that looks something up: it searches, reads what it has found, and answers.
    const QUERY = '斑马 & "zebra" 50%'
    const asked = []
    const chats = []
    let at
    const answers = {
      '/search': (url, { headers }) => {
        asked.push({ query: url.searchParams.get('q'), key: headers['x-key'], agent: headers['user-agent'] })
        if (headers['x-key'] !== 'smoke key') return [401, 'application/json', '{"detail":"no such key"}']
        const results = [{ title: '<b>Zebras</b> &amp; 斑马', url: `${at}/zebras`, content: 'Animals with stripes.', publishedDate: '2026-12-31' }]
        return [200, 'application/json', JSON.stringify({ results })]
      },
      '/zebras': () => [200, 'text/html; charset=utf-8', '<title>On zebras</title><nav>Menu</nav><main><h1>Zebras</h1><p>A zebra sleeps standing up. 斑马站着睡觉。</p></main>'],
      '/v1/models': () => [200, 'application/json', '{"object":"list","data":[{"id":"searcher","object":"model"}]}'],
      '/v1/chat/completions': (url, { body }) => {
        const chat = JSON.parse(body)
        const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
        let delta = { content: 'A title' }
        if (chat.tools) {
          chats.push(chat)
          const read = chat.messages.filter(({ role }) => role === 'tool').map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)))
          if (read.length === 0) delta = call('web_search', { query: QUERY })
          else if (read.length === 1) delta = call('web_fetch', { url: `${at}/zebras` })
          else delta = { content: `I have read: ${/A zebra sleeps[^"\\]*/.exec(read[1])}` }
        }
        const part = (choice) => ({ id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'searcher', choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }] })
        const end = part({ finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' })
        if (!chat.stream) return [200, 'application/json', JSON.stringify({ ...end, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...delta }, finish_reason: 'stop' }] })]
        return [200, 'text/event-stream', `${[part({ delta: { role: 'assistant', ...delta } }), end].map((one) => `data: ${JSON.stringify(one)}\n\n`).join('')}data: [DONE]\n\n`]
      },
    }
    const server = http.createServer(async (request, response) => {
      let body = ''
      for await (const data of request.setEncoding('utf8')) body += data
      const url = new URL(request.url, 'http://localhost')
      const [status, type, text] = answers[url.pathname] ? answers[url.pathname](url, { headers: request.headers, body }) : [404, 'text/plain', 'nothing here']
      response.writeHead(status, { 'content-type': type }).end(text)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    at = `http://127.0.0.1:${server.address().port}`

    await go('/settings/web-search')
    await usePreset('SearXNG')
    // Only the form is filled in, and everything in there can be changed.
    assert.equal(await field('url').inputValue(), 'http://localhost:8080/search?q=$(QUERY)&format=json')
    await field('url').fill(`${at}/search?q=$(QUERY)&format=json`)
    await field('headers').fill('X-Key: $(APIKEY)')
    await field('api-key').fill('wrong')
    assert.match((await trySearch(QUERY)).error, /HTTP 401: .*no such key/)
    await field('api-key').fill('smoke key')
    const { results } = await trySearch(QUERY)
    assert.equal(results.replace(/\s*\n\s*/g, ' | '), `Zebras & 斑马 | ${at}/zebras | Animals with stripes.`)
    assert.deepEqual(asked.map(({ query, key }) => [query, key]), [[QUERY, 'wrong'], [QUERY, 'smoke key']])
    assert.match(asked[0].agent, /^Mozilla/)
    await page.screenshot({ path: path.join(opt.out, '11-web-search-found.png'), fullPage: true })
    if ((await field('enabled').getAttribute('data-state')) !== 'checked') await field('enabled').click()

    await go('/settings/providers')
    await page.getByRole('button').filter({ has: page.locator('svg.tabler-icon-plus') }).first().click()
    await page.getByTestId('provider-name-input').fill('smoke')
    await page.getByTestId('provider-base-url-input').fill(`${at}/v1`)
    await page.getByTestId('provider-api-key-input').fill('none')
    await page.getByTestId('add-provider-submit').click()
    await page.getByTestId('add-model-trigger').click()
    await page.getByTestId('model-combobox-input').fill('searcher')
    await page.keyboard.press('Escape')
    await page.getByTestId('add-model-submit').click()
    await page.getByTestId('add-model-dialog').waitFor({ state: 'detached' })
    await page.locator('svg.tabler-icon-pencil').last().click()
    await page.locator('#tools-capability').click()
    await page.getByRole('button', { name: 'Save Changes' }).click()
    await page.keyboard.press('Escape')

    await go('/')
    await page.getByTestId('model-selector-trigger').click()
    await page.getByTestId('model-option-searcher').click()
    await page.getByTestId('chat-input').fill('How do zebras sleep?')
    await page.getByTestId('send-message-button').click()
    const answer = page.locator('[data-testid="message-item"][data-message-role="assistant"]').last()
    await until('answer of the model', 60_000, async () => /I have read: A zebra sleeps standing up\. 斑马站着睡觉。/.test(await answer.innerText()))
    assert.deepEqual(chats[0].tools.map(({ function: { name } }) => name).filter((name) => /^web_/.test(name)).sort(), ['web_fetch', 'web_search'])
    assert.equal(asked.length, 3)
    await page.screenshot({ path: path.join(opt.out, '11-web-search-chat.png') })
    server.close()
  })

  if (opt.live)
    await step('search engines on the internet', async () => {
      await go('/settings/web-search')
      for (const name of ['Bing', 'DuckDuckGo', 'Exa', 'You.com']) {
        await usePreset(name)
        const found = await trySearch('天气 北京')
        console.log(`      ${name}: ${JSON.stringify(found).slice(0, 400)}`)
      }
    })

  await step('settings pages', async () => {
    for (const name of ['general', 'interface', 'attachments', 'web-search', 'shell', 'memories', 'prompts', 'providers', 'hardware', 'extensions']) {
      await go(`/settings/${name}`)
      await page.screenshot({ path: path.join(opt.out, `11-${name}.png`) })
    }
  })

  await step('manual', async () => {
    const shown = async (name) => {
      await until('manual', 30_000, () =>
        powershell(`(Get-Process hh -ErrorAction SilentlyContinue | Where-Object MainWindowTitle).MainWindowTitle`)
      )
      // The viewer opens its window even when it cannot show the page.
      const dark = await until('page in the manual', 30_000, () => Number(powershell(DARK_PIXELS)) || 0)
      console.log(`      ${name}: ${dark} dark pixels`)
      desktop(`12-manual-${name}`)
      powershell(`Stop-Process -Name hh -Force`)
      await sleep(1000)
    }
    await go('/settings/general')
    await page.getByTestId('open-help-button').click()
    await shown('start')
    await invoke('open_help', { topic: '/desktop/quickstart.html' })
    await shown('topic')
    await go('/settings/providers/llamacpp')
    await page.getByText('How to', { exact: true }).click()
    await shown('heading')
  })

  await step('nothing asked of the internet, no script errors', async () => {
    assert.deepEqual([...outside], [])
    assert.deepEqual(errors, [])
  })
} finally {
  await browser.close()
}
console.log(failures.length ? `failed: ${failures.join(', ')}` : 'all passed')
process.exit(failures.length ? 1 : 0)
