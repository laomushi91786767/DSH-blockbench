/**
 * Blockbench Control — a DeepSeek Harness host plugin that launches, inspects and edits the
 * Blockbench desktop model editor by speaking the Chrome DevTools protocol with its renderer.
 *
 * The plugin exposes model-facing tools (blockbench_*) and keeps one Blockbench window under
 * control until it is closed. It needs no Blockbench-side plugin: a window started with
 * `--remote-debugging-port=<port>` is enough.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import * as cdp from './lib/cdp.js'
import * as page from './lib/page.js'

export const name = 'blockbench-control'
export const inject = ['tools']

const execFileAsync = promisify(execFile)

const DEFAULT_OPTIONS = {
  port: 9222,
  outputDir: 'blockbench',
  launchTimeoutMs: 45000,
  evalTimeoutMs: 30000,
}

const SUPPORTED_FORMATS = [
  'java_block',
  'bedrock',
  'bedrock_block',
  'bedrock_old',
  'free',
  'modded_entity',
  'optifine_entity',
  'optifine_part',
  'skin',
  'image',
]

const CLOSE_MATCH_LIMIT = 12
const MAX_IMPORT_BYTES = 32 * 1024 * 1024
const MIME_BY_EXTENSION = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
}

/** Clamp an optional numeric option. */
function clampNumber(value, minimum, maximum, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.round(number)))
}

/** Normalize the bundle config row into runtime options. */
function normalizeOptions(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const port = clampNumber(raw.port, 1024, 65535, DEFAULT_OPTIONS.port)
  const outputDir = typeof raw.outputDir === 'string' && raw.outputDir.trim() ? raw.outputDir.trim() : DEFAULT_OPTIONS.outputDir
  return {
    port,
    outputDir,
    executable: typeof raw.executable === 'string' && raw.executable.trim() ? raw.executable.trim() : null,
    launchTimeoutMs: clampNumber(raw.launchTimeoutMs, 5000, 180000, DEFAULT_OPTIONS.launchTimeoutMs),
    evalTimeoutMs: clampNumber(raw.evalTimeoutMs, 1000, 120000, DEFAULT_OPTIONS.evalTimeoutMs),
  }
}

/**
 * Candidate Blockbench paths from the environment and the classic per-user/per-machine install roots
 * (used by the NSIS installer of Blockbench 4.x/5.x).
 */
function standardExecutableCandidates() {
  const candidates = []
  for (const root of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]) {
    if (!root) continue
    candidates.push(path.join(root, 'Programs', 'Blockbench', 'Blockbench.exe'))
    candidates.push(path.join(root, 'Blockbench', 'Blockbench.exe'))
  }
  candidates.push('C:\\Program Files\\Blockbench\\Blockbench.exe', 'C:\\Program Files (x86)\\Blockbench\\Blockbench.exe')
  return candidates
}

/**
 * Candidate Blockbench paths from every readable drive root, which covers portable installs such as
 * `D:\blockbench\Blockbench.exe` chosen during a Blockbench update.
 */
function driveExecutableCandidates() {
  const candidates = []
  for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`
    if (!existsSync(root)) continue
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^blockbench/i.test(entry.name)) {
          candidates.push(path.join(root, entry.name, 'Blockbench.exe'))
        }
      }
    } catch (error) {
      // A drive root can be unreadable (empty card reader, locked volume, ...); keep looking.
    }
    candidates.push(path.join(root, 'Program Files', 'Blockbench', 'Blockbench.exe'))
    candidates.push(path.join(root, 'Program Files (x86)', 'Blockbench', 'Blockbench.exe'))
  }
  return candidates
}

/**
 * Ask the installed Blockbench shortcuts for their target, so a Blockbench update that moves or
 * reinstalls the app is still found. Returns null when PowerShell or the shortcuts are unavailable.
 */
async function executableFromShortcuts() {
  const script = String.raw`$ErrorActionPreference='SilentlyContinue'; $shell=New-Object -ComObject WScript.Shell; $dirs=@("$env:USERPROFILE\Desktop","C:\Users\Public\Desktop","$env:APPDATA\Microsoft\Windows\Start Menu\Programs","C:\ProgramData\Microsoft\Windows\Start Menu\Programs"); foreach($dir in $dirs){ Get-ChildItem -LiteralPath $dir -Filter 'Blockbench*.lnk' -Recurse -ErrorAction SilentlyContinue | ForEach-Object { $t=$shell.CreateShortcut($_.FullName).TargetPath; if($t -and (Test-Path -LiteralPath $t)){ $t } } }`
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15000, windowsHide: true })
    const targets = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    return targets.find(target => /Blockbench\.exe$/i.test(target)) || null
  } catch (error) {
    return null
  }
}

/** A previously resolved executable; the shortcut lookup is slow, so remember the hit. */
let cachedExecutable = null

/**
 * Locate a Blockbench executable: explicit argument, plugin config, standard install roots, the
 * Desktop/Start Menu shortcuts, then every drive root.
 */
async function resolveExecutable(options, explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  if (options.executable) return options.executable
  const candidates = standardExecutableCandidates()
  candidates.push(...driveExecutableCandidates())
  const found = candidates.find(candidate => existsSync(candidate))
  if (found) return found
  if (cachedExecutable && existsSync(cachedExecutable)) return cachedExecutable
  const shortcut = await executableFromShortcuts()
  if (shortcut && existsSync(shortcut)) {
    cachedExecutable = shortcut
    return shortcut
  }
  return null
}

/** Whether a Blockbench.exe process currently exists. */
async function blockbenchRunning() {
  try {
    const { stdout } = await execFileAsync('tasklist.exe', ['/FI', 'IMAGENAME eq Blockbench.exe', '/FO', 'CSV', '/NH'], { timeout: 8000, windowsHide: true })
    return /Blockbench\.exe/i.test(stdout)
  } catch (error) {
    return false
  }
}

/** Terminate every Blockbench.exe process. */
async function killBlockbench() {
  try {
    await execFileAsync('taskkill.exe', ['/F', '/T', '/IM', 'Blockbench.exe'], { timeout: 10000, windowsHide: true })
  } catch (error) {
    // Nothing was running, or the process already exited.
  }
  await new Promise(resolve => setTimeout(resolve, 600))
}

/** Start Blockbench detached with the DevTools port enabled. Returns the pid or a spawn error. */
function launchBlockbench(executable, port, extraArgs) {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_ENABLE_LOGGING
  const args = [`--remote-debugging-port=${port}`]
  if (Array.isArray(extraArgs)) {
    for (const argument of extraArgs) {
      if (typeof argument === 'string' && argument.trim()) args.push(argument.trim())
    }
  }
  let spawnError = null
  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
    cwd: path.dirname(executable),
    env,
    windowsHide: false,
  })
  child.once('error', error => {
    spawnError = error
  })
  child.unref()
  return { pid: child.pid ?? null, spawnError: () => spawnError }
}

/** Short timestamp usable inside file names. */
function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
}

/** Make a project name safe as a file name. */
function sanitizeFileName(value) {
  const name = String(value || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  return name.slice(0, 80) || 'model'
}

/** Read PNG dimensions from its IHDR chunk; null when the buffer is not a PNG. */
function pngSize(buffer) {
  if (!buffer || buffer.length < 24) return null
  const signature = '89504e470d0a1a0a'
  if (buffer.subarray(0, 8).toString('hex') !== signature) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** Render a JSON value as a truncated string. */
function stringify(value, limit = 12000) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch (error) {
    text = String(value)
  }
  if (typeof text !== 'string') text = String(text)
  return text.length > limit ? `${text.slice(0, limit)}\n… (truncated, ${text.length} chars total)` : text
}

/**
 * Register the Blockbench control tools.
 * @param ctx - Cordis context carrying the tool registry.
 * @param config - bundle row config (port, executable, outputDir, timeouts).
 */
export function apply(ctx, config) {
  const options = normalizeOptions(config)

  /** Resolve the session working directory for relative file paths. */
  const baseDirectory = exec => {
    try {
      const service = ctx.get('workingDirectory')
      const session = exec && exec.agent ? exec.agent.session : undefined
      const directory = service && session ? service.get(session) : undefined
      if (typeof directory === 'string' && directory) return directory
    } catch (error) {
      // Fall back to the Harness process directory.
    }
    return process.cwd()
  }

  /** Resolve a user-supplied or default output path. */
  const outputPath = (exec, userPath, fallbackName) => {
    const base = baseDirectory(exec)
    if (typeof userPath === 'string' && userPath.trim()) {
      const trimmed = userPath.trim()
      return path.isAbsolute(trimmed) ? trimmed : path.resolve(base, trimmed)
    }
    return path.resolve(base, options.outputDir, fallbackName)
  }

  /** Write a file, creating parent directories. */
  const writeOutput = (target, data) => {
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, data)
    return statSync(target).size
  }

  /** Evaluate one page function through a live CDP session. */
  const runPage = (session, fn, args) => {
    const expression = `(${fn.toString()})(${args === undefined ? '' : JSON.stringify(args)})`
    return session.evaluate(expression, { awaitPromise: true, timeoutMs: options.evalTimeoutMs })
  }

  /** Open a session, run the callback and always close the connection. */
  const withPage = async callback => {
    let session
    try {
      session = await cdp.connect(options.port, { timeoutMs: 5000 })
    } catch (error) {
      throw new Error(`${error.message} Start it with blockbench_launch, or launch Blockbench manually with --remote-debugging-port=${options.port}.`)
    }
    try {
      return await callback(session)
    } finally {
      session.close()
    }
  }

  const dismissDialogs = async session => {
    try {
      const result = await runPage(session, page.pageDismissDialogs)
      return result && typeof result === 'object' ? result : { closed: 0, remaining: 0 }
    } catch (error) {
      return { closed: 0, remaining: null, error: error.message }
    }
  }

  const renderText = (args, value) => [{ type: 'text', text: stringify(value) }]
  const outputContract = render => ({ schema: { type: 'object' }, render: render || renderText })
  const register = definition => ctx.tools.register({ ...definition, output: outputContract(definition.render) })
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  // ---------------------------------------------------------------------------------------------
  // Connection lifecycle
  // ---------------------------------------------------------------------------------------------

  register({
    name: 'blockbench_launch',
    timeoutMs: 180000,
    description:
      'Launch Blockbench with its DevTools control port, or attach to an already running controlled instance. ' +
      'Call this once before any other blockbench_* tool. It removes the inherited ELECTRON_RUN_AS_NODE flag, starts Blockbench detached and waits until the window answers. ' +
      'If a Blockbench process is already running without the DevTools port, this fails unless force is true (which terminates it and loses unsaved changes).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        executable: { type: 'string', description: 'Absolute path to Blockbench.exe. Defaults to the plugin config or a detected installation.' },
        force: { type: 'boolean', description: 'Terminate a running Blockbench that was started without the DevTools port.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Extra command line arguments passed to Blockbench.' },
        timeoutMs: { type: 'integer', description: 'Milliseconds to wait for the DevTools endpoint (default from config).' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: value.state === 'already-connected'
        ? `Blockbench ${value.version ?? ''} is already controlled on 127.0.0.1:${value.port}.`
        : `Launched Blockbench ${value.version ?? ''} (pid ${value.pid ?? 'unknown'}) on 127.0.0.1:${value.port}.`,
    }],
    async execute(args) {
      const port = options.port
      const existing = await cdp.probe(port)
      if (existing) {
        try {
          await cdp.waitForBlockbench(port, 8000)
        } catch (error) {
          // It answered at the version probe; report the connection anyway.
        }
        return { state: 'already-connected', port, version: existing.version, pid: null, target: existing.target, executable: null }
      }
      const executable = await resolveExecutable(options, args && args.executable)
      if (!executable) {
        throw new Error(
          'Blockbench was not found. Pass executable=<absolute path to Blockbench.exe> or set the plugin config `executable`.',
        )
      }
      if (!existsSync(executable)) throw new Error(`Blockbench executable does not exist: ${executable}`)
      if (await blockbenchRunning()) {
        if (!(args && args.force === true)) {
          throw new Error(
            'A Blockbench process is already running without the DevTools port. Close it and call blockbench_launch again, ' +
            'or call blockbench_launch with force:true to terminate it (unsaved changes will be lost).',
          )
        }
        await killBlockbench()
      }
      const launched = launchBlockbench(executable, port, args && args.args)
      const waitMs = clampNumber(args && args.timeoutMs, 5000, 180000, options.launchTimeoutMs)
      try {
        await cdp.waitForPage(port, waitMs)
        await cdp.waitForBlockbench(port, waitMs)
      } catch (error) {
        const spawnError = launched.spawnError()
        const detail = spawnError ? ` The spawn failed: ${spawnError.message}` : ''
        throw new Error(`${error.message}.${detail}`)
      }
      const info = await cdp.probe(port)
      if (!info) throw new Error('Blockbench started but its DevTools page did not answer; try again after the window finishes loading.')
      return {
        state: 'launched',
        port,
        version: info.version,
        pid: launched.pid,
        executable,
        target: info.target,
      }
    },
  })

  register({
    name: 'blockbench_status',
    timeoutMs: 60000,
    description:
      'Report the Blockbench connection, app version, the open project (format, name, texture resolution, saved flag), ' +
      'outliner elements with their geometry and textures, groups, textures and whether a modal dialog is open.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    render: (args, value) => {
      const lines = []
      lines.push(`Blockbench ${value.app?.version ?? 'unknown'} on 127.0.0.1:${value.port}`)
      if (value.project) {
        lines.push(
          `Project: ${value.project.name || '(unnamed)'} | format ${value.project.format} (${value.project.formatName || ''}) | ` +
          `texture ${value.project.textureWidth}x${value.project.textureHeight} | saved ${value.project.saved}` +
          (value.project.javaBlockVersion ? ` | java_block_version ${value.project.javaBlockVersion}` : ''),
        )
      } else {
        lines.push('No project is open (Blockbench start screen). Use blockbench_new_project first.')
      }
      if (Array.isArray(value.elements) && value.elements.length) {
        lines.push('Elements:')
        for (const element of value.elements.slice(0, 40)) {
          lines.push(`  - ${element.name} [${element.type}] from ${JSON.stringify(element.from)} to ${JSON.stringify(element.to)}` +
            (element.rotation && element.rotation.some(n => n !== 0) ? ` rotation ${JSON.stringify(element.rotation)}` : ''))
        }
      } else if (value.project) {
        lines.push('Elements: (none)')
      }
      if (Array.isArray(value.textures) && value.textures.length) {
        lines.push('Textures: ' + value.textures.map(texture => `${texture.name} ${texture.width}x${texture.height}`).join(', '))
      }
      if (Array.isArray(value.groups) && value.groups.length) {
        lines.push('Groups: ' + value.groups.map(group => group.name).join(', '))
      }
      if (value.dialogsOpen) lines.push(`Open dialogs: ${value.dialogsOpen}`)
      return [{ type: 'text', text: lines.join('\n') }]
    },
    async execute() {
      const snapshot = await withPage(session => runPage(session, page.pageStatus))
      return { connected: true, port: options.port, ...snapshot }
    },
  })

  register({
    name: 'blockbench_eval',
    timeoutMs: 120000,
    description:
      'Run arbitrary JavaScript inside the Blockbench window and return its JSON result (promises are awaited). ' +
      'This is the escape hatch for anything the typed tools do not cover. Available page globals include ' +
      'Blockbench, Project, Format, Formats, Outliner, Cube, Group, Texture, Mesh, Codecs, BarItems, Undo, Canvas, Modes, Settings, ' +
      'plus functions newProject(format), new Texture({name}).fromDataURL(url), Project.elements, Project.textures, ' +
      'Codecs.project.compile({raw:false}) and Codecs.<id>.compile(). ' +
      'Example: `Project.elements.map(e => ({ name: e.name, from: e.from }))`.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['expression'],
      properties: {
        expression: { type: 'string', description: 'JavaScript expression evaluated in the Blockbench renderer. Use an async IIFE or add `await` for async work.' },
        awaitPromise: { type: 'boolean', description: 'Await a returned promise (default true).' },
        maxChars: { type: 'integer', description: 'Maximum characters of serialized result kept in the tool result (default 20000).' },
      },
    },
    render: (args, value) => {
      if (value.ok === false) return [{ type: 'text', text: `Evaluation failed: ${value.error}${value.details ? `\n${value.details}` : ''}` }]
      if (value.truncated) return [{ type: 'text', text: `${value.preview}\n… (truncated, ${value.length} chars total)` }]
      const result = value.result
      return [{ type: 'text', text: typeof result === 'string' ? result : stringify(result) }]
    },
    async execute(args) {
      const expression = args && args.expression
      if (typeof expression !== 'string' || !expression.trim()) throw new Error('blockbench_eval requires a non-empty expression')
      const maxChars = clampNumber(args.maxChars, 1000, 200000, 20000)
      return withPage(async session => {
        let value
        try {
          value = await session.evaluate(expression, { awaitPromise: args.awaitPromise !== false, timeoutMs: options.evalTimeoutMs })
        } catch (error) {
          return { ok: false, error: error.message, details: error.details ? String(error.details).slice(0, 4000) : null }
        }
        let json
        try {
          json = JSON.stringify(value)
        } catch (error) {
          json = undefined
        }
        if (json === undefined) return { ok: true, result: String(value), note: 'The page result was not JSON-serializable and was converted to a string.' }
        if (json.length > maxChars) return { ok: true, truncated: true, length: json.length, preview: json.slice(0, maxChars) }
        return { ok: true, result: value }
      })
    },
  })

  // ---------------------------------------------------------------------------------------------
  // Project and geometry
  // ---------------------------------------------------------------------------------------------

  register({
    name: 'blockbench_new_project',
    timeoutMs: 90000,
    description:
      'Start a new Blockbench project (replacing the current one after dismissing blocking dialogs) in the requested format, ' +
      'optionally setting the project name and texture resolution. Formats: ' + SUPPORTED_FORMATS.join(', ') + '.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        format: { type: 'string', enum: SUPPORTED_FORMATS, description: 'Blockbench format id (default java_block).' },
        name: { type: 'string', description: 'Project name.' },
        textureWidth: { type: 'integer', description: 'Texture width in pixels (e.g. 16, 32, 64).' },
        textureHeight: { type: 'integer', description: 'Texture height in pixels (e.g. 16, 32, 64).' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: `Created project "${value.name || '(unnamed)'}" in format ${value.format} (${value.formatName}), texture ${value.textureWidth}x${value.textureHeight}.`,
    }],
    async execute(args) {
      return withPage(async session => {
        await dismissDialogs(session)
        return runPage(session, page.pageNewProject, args || {})
      })
    },
  })

  register({
    name: 'blockbench_add_cube',
    timeoutMs: 90000,
    description:
      'Add a cube to the current Blockbench project. Coordinates are Blockbench model units; from/to are the two opposite corners, ' +
      'origin is the rotation pivot. Optionally attach an existing texture to every face and place the cube inside an existing group. ' +
      'The new cube is selected so a following blockbench_screenshot shows it highlighted.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: 'Element name (default "cube").' },
        from: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Corner [x,y,z] in model units.' },
        to: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Opposite corner [x,y,z] in model units.' },
        origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Rotation pivot [x,y,z] (default [0,0,0]).' },
        rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'Rotation [x,y,z] in degrees.' },
        color: { type: 'integer', description: 'Blockbench element color index 0-7.' },
        texture: { type: 'string', description: 'Existing texture name or uuid applied to every face.' },
        parent: { type: 'string', description: 'Existing group name that receives the cube.' },
        select: { type: 'boolean', description: 'Select the new cube (default true).' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: `Added cube "${value.name}" from ${JSON.stringify(value.from)} to ${JSON.stringify(value.to)}` +
        (value.texture ? ` with texture ${value.texture}` : '') + `. Elements: ${(value.elements || []).join(', ') || '(none)'}`,
    }],
    async execute(args) {
      return withPage(session => runPage(session, page.pageAddCube, args || {}))
    },
  })

  register({
    name: 'blockbench_edit_element',
    timeoutMs: 90000,
    description:
      'Edit an existing element: rename it, move/resize it (from/to), move its pivot (origin), rotate it, inflate it, change its color or visibility, ' +
      'or apply a texture to all (or the listed) faces. The element is matched by current name or uuid.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Current element name or uuid.' },
        newName: { type: 'string', description: 'New element name.' },
        from: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'New corner [x,y,z].' },
        to: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'New opposite corner [x,y,z].' },
        origin: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'New rotation pivot [x,y,z].' },
        rotation: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'New rotation [x,y,z] in degrees.' },
        inflate: { type: 'number', description: 'Inflate amount.' },
        color: { type: 'integer', description: 'Blockbench element color index 0-7.' },
        visibility: { type: 'boolean', description: 'Whether the element is visible.' },
        locked: { type: 'boolean', description: 'Whether the element is locked.' },
        texture: { type: 'string', description: 'Existing texture name or uuid to apply.' },
        faces: { type: 'array', items: { type: 'string' }, description: 'Faces that receive the texture (default all faces).' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: `Updated element "${value.name}" from ${JSON.stringify(value.from)} to ${JSON.stringify(value.to)}` +
        (value.texture ? ` with texture ${value.texture}` : '') + '.',
    }],
    async execute(args) {
      return withPage(session => runPage(session, page.pageEditElement, args || {}))
    },
  })

  register({
    name: 'blockbench_delete_element',
    timeoutMs: 60000,
    description: 'Delete one or more elements (matched by name or uuid) from the current project.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['names'],
      properties: {
        names: { type: 'array', items: { type: 'string' }, description: 'Element names or uuids to delete.' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Deleted ${JSON.stringify(value.removed)}. Remaining elements: ${(value.elements || []).join(', ') || '(none)'}` }],
    async execute(args) {
      return withPage(session => runPage(session, page.pageDeleteElements, args || {}))
    },
  })

  register({
    name: 'blockbench_texture',
    timeoutMs: 90000,
    description:
      'Manage project textures. Actions: list, create (from an image file path, a data URL, or a solid color), ' +
      'apply (assign an existing texture to an element\'s faces), delete. Image paths are read by the Harness and streamed into Blockbench.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'apply', 'delete'], description: 'Operation to run.' },
        name: { type: 'string', description: 'Texture name (used for create/apply/delete).' },
        path: { type: 'string', description: 'Image file path for create (png/jpg/gif/webp/bmp).' },
        dataUrl: { type: 'string', description: 'Inline data URL for create (alternative to path).' },
        color: { type: 'string', description: 'Solid color (e.g. #cc2222) for create.' },
        width: { type: 'integer', description: 'Solid color texture width (default project resolution).' },
        height: { type: 'integer', description: 'Solid color texture height (default project resolution).' },
        element: { type: 'string', description: 'Element name for apply.' },
        faces: { type: 'array', items: { type: 'string' }, description: 'Faces for apply (default all).' },
      },
    },
    render: (args, value) => [{ type: 'text', text: stringify(value, 4000) }],
    async execute(args, exec) {
      const source = { ...(args || {}) }
      if (source.action === 'create' && source.path) {
        const imagePath = path.isAbsolute(source.path) ? source.path : path.resolve(baseDirectory(exec), source.path)
        if (!existsSync(imagePath)) throw new Error(`Image file does not exist: ${imagePath}`)
        const extension = path.extname(imagePath).toLowerCase()
        const mime = MIME_BY_EXTENSION[extension]
        if (!mime) throw new Error(`Unsupported image extension "${extension || '(none)'}". Use png, jpg, gif, webp or bmp.`)
        const bytes = readFileSync(imagePath)
        source.dataUrl = `data:${mime};base64,${bytes.toString('base64')}`
        source.fileName = path.basename(imagePath)
        delete source.path
      }
      return withPage(session => runPage(session, page.pageTexture, source))
    },
  })

  register({
    name: 'blockbench_set_resolution',
    timeoutMs: 60000,
    description: 'Set the texture resolution of the current project (width and height in pixels).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['width', 'height'],
      properties: {
        width: { type: 'integer', description: 'Texture width in pixels.' },
        height: { type: 'integer', description: 'Texture height in pixels.' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Project texture resolution is now ${value.textureWidth}x${value.textureHeight}.` }],
    async execute(args) {
      return withPage(session => runPage(session, page.pageSetResolution, args || {}))
    },
  })

  // ---------------------------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------------------------

  register({
    name: 'blockbench_save',
    timeoutMs: 120000,
    description:
      'Save the current project as a .bbmodel file. Defaults to <workspace>/' + options.outputDir + '/<project-name>.bbmodel; ' +
      'relative paths resolve against the session workspace. Marks the project saved in Blockbench.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Target file path (default derived from the project name).' },
        overwrite: { type: 'boolean', description: 'Allow replacing an existing file (default true).' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Saved project to ${value.path} (${value.bytes} bytes).` }],
    async execute(args, exec) {
      return withPage(async session => {
        const compiled = await runPage(session, page.pageCompileProject)
        const target = outputPath(exec, args && args.path, `${sanitizeFileName(compiled.name)}.bbmodel`)
        const finalPath = path.extname(target) ? target : `${target}.bbmodel`
        if (existsSync(finalPath) && args && args.overwrite === false) throw new Error(`Refusing to overwrite ${finalPath}`)
        const bytes = writeOutput(finalPath, compiled.content)
        await runPage(session, page.pageMarkSaved, { path: finalPath })
        return { path: finalPath, bytes, name: compiled.name, format: compiled.format }
      })
    },
  })

  register({
    name: 'blockbench_export',
    timeoutMs: 120000,
    description:
      'Compile/export the current project through a Blockbench codec and write the result to a file. ' +
      'Codec ids (Blockbench 4.x and 5.x; the available set grows between Blockbench releases and can be read from the page with blockbench_eval `Object.keys(Codecs)`): ' +
      'project (bbmodel), java_block, bedrock, bedrock_old, bedrock_voxel_shape, bedrock_entity_file, obj, fbx, gltf, collada, stl, image, modded_entity, optifine_entity, optifine_part, skin_model. ' +
      'Defaults to java_block and <workspace>/' + options.outputDir + '/<project-name>.<codec-extension>.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        codec: { type: 'string', description: 'Codec id (default java_block).' },
        path: { type: 'string', description: 'Target file path; the codec extension is appended when missing.' },
        options: { type: 'object', additionalProperties: true, description: 'Codec compile options.' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Exported ${value.codec} model to ${value.path} (${value.bytes} bytes).` }],
    async execute(args, exec) {
      return withPage(async session => {
        const compiled = await runPage(session, page.pageExportCodec, {
          codec: (args && args.codec) || 'java_block',
          options: args && args.options,
        })
        const target = outputPath(exec, args && args.path, `${sanitizeFileName(compiled.name)}.${compiled.extension}`)
        const finalPath = path.extname(target) ? target : `${target}.${compiled.extension}`
        const bytes = writeOutput(finalPath, compiled.content)
        return { path: finalPath, bytes, codec: compiled.codec, extension: compiled.extension }
      })
    },
  })

  register({
    name: 'blockbench_import',
    timeoutMs: 120000,
    description: 'Load a .bbmodel project file into Blockbench, replacing the current project after dismissing blocking dialogs.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Path of the .bbmodel file.' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: `Imported ${value.path} into Blockbench: format ${value.format}, ${(value.elements || []).length} element(s), ` +
        `${(value.textures || []).length} texture(s).`,
    }],
    async execute(args, exec) {
      if (!args || typeof args.path !== 'string' || !args.path.trim()) throw new Error('blockbench_import requires a file path')
      const base = baseDirectory(exec)
      const filePath = path.isAbsolute(args.path) ? args.path : path.resolve(base, args.path)
      if (!existsSync(filePath)) throw new Error(`Model file does not exist: ${filePath}`)
      const size = statSync(filePath).size
      if (size > MAX_IMPORT_BYTES) throw new Error(`Model file is too large (${size} bytes; limit ${MAX_IMPORT_BYTES})`)
      const content = readFileSync(filePath, 'utf8')
      return withPage(async session => {
        await dismissDialogs(session)
        const result = await runPage(session, page.pageImportProject, { content, path: filePath })
        return { path: filePath, ...result }
      })
    },
  })

  // ---------------------------------------------------------------------------------------------
  // Observation and UI
  // ---------------------------------------------------------------------------------------------

  register({
    name: 'blockbench_screenshot',
    timeoutMs: 60000,
    description:
      'Capture the Blockbench window as a PNG file (default <workspace>/' + options.outputDir + '/screenshot-<timestamp>.png). ' +
      'Returns the saved path; read it with the image reading tool to actually see the model.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Target PNG path (default generated in the output directory).' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Screenshot saved to ${value.path} (${value.width}x${value.height}, ${value.bytes} bytes).` }],
    async execute(args, exec) {
      return withPage(async session => {
        const buffer = await session.screenshot()
        const target = outputPath(exec, args && args.path, `screenshot-${timestamp()}.png`)
        const finalPath = path.extname(target) ? target : `${target}.png`
        const bytes = writeOutput(finalPath, buffer)
        const size = pngSize(buffer) || { width: null, height: null }
        return { path: finalPath, bytes, width: size.width, height: size.height }
      })
    },
  })

  register({
    name: 'blockbench_action',
    timeoutMs: 60000,
    description:
      'Trigger a Blockbench action from its toolbar/menu id, for example undo, redo, select_all, unselect_all, duplicate, ' +
      'focus_on_selection, screenshot_model, screenshot_app, add_group or add_texture_mesh. ' +
      'An unknown id returns close matches.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Blockbench BarItems action id.' },
      },
    },
    render: (args, value) => [{ type: 'text', text: `Triggered Blockbench action "${value.triggered}".` }],
    async execute(args) {
      if (!args || typeof args.id !== 'string' || !args.id.trim()) throw new Error('blockbench_action requires an action id')
      return withPage(session => runPage(session, page.pageAction, { id: args.id.trim() }))
    },
  })

  register({
    name: 'blockbench_close',
    timeoutMs: 60000,
    description:
      'Close the controlled Blockbench window (marking the project saved first so no save prompt appears). ' +
      'Falls back to terminating the Blockbench process when force is true (default).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force: { type: 'boolean', description: 'Terminate the process if the window does not close (default true).' },
      },
    },
    render: (args, value) => [{
      type: 'text',
      text: value.closed
        ? `Blockbench is closed${value.forced ? ' (process terminated)' : ''}.`
        : 'Blockbench is still running; retry with force:true to terminate the process.',
    }],
    async execute(args) {
      const force = !args || args.force !== false
      try {
        await withPage(async session => {
          try {
            await runPage(session, page.pagePrepareClose)
          } catch (error) {
            // The page may disappear while answering.
          }
          try {
            // Browser.close quits the Electron app instead of leaving a windowless process.
            await session.send('Browser.close', {}, 5000)
          } catch (error) {
            // The DevTools socket closes as the app quits.
          }
        })
      } catch (error) {
        // Not connected: fall through to the process check.
      }
      await sleep(2000)
      let alive = await cdp.probe(options.port)
      let running = await blockbenchRunning()
      let forced = false
      if ((alive || running) && force) {
        forced = true
        await killBlockbench()
        await sleep(1200)
        alive = await cdp.probe(options.port)
        running = await blockbenchRunning()
      }
      return { closed: !alive && !running, forced, port: options.port }
    },
  })
}
