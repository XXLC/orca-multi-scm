import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

export type ResolvedCommand = {
  command: string
  prefixArgs: string[]
}

export type ProcessExecResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export class CommandExecError extends Error {
  code = 'action_failed'
  stderr: string

  constructor(message: string, stderr = '') {
    super(message)
    this.name = 'CommandExecError'
    this.stderr = stderr
  }
}

export async function isFileExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

function getExtraWindowsDirs(cmdName: string): string[] {
  if (process.platform !== 'win32') return []
  const lower = cmdName.toLowerCase()
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const userProfile = os.homedir()
  const dirs: string[] = []
  if (lower === 'gh') {
    dirs.push(
      path.join(programFiles, 'GitHub CLI'),
      path.join(localAppData, 'Programs', 'GitHub CLI'),
      path.join(userProfile, 'scoop', 'shims')
    )
  } else if (lower === 'glab') {
    dirs.push(
      path.join(programFiles, 'glab'),
      path.join(localAppData, 'Programs', 'glab'),
      path.join(userProfile, 'scoop', 'shims')
    )
  }
  return dirs
}

export async function findInPath(cmdName: string): Promise<string | null> {
  const envPath = process.env.PATH || process.env.Path || ''
  const dirs = [...envPath.split(path.delimiter).filter(Boolean), ...getExtraWindowsDirs(cmdName)]

  if (process.platform === 'win32') {
    const exts = ['.exe', '.cmd', '.bat', '.com']
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmdName}${ext}`)
        if (await isFileExecutable(candidate)) return candidate
      }
    }
    return null
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, cmdName)
    if (await isFileExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Resolves Windows npm .cmd shims directly to `node <script.js>` so arguments
 * with newlines/quotes never pass through cmd.exe escaping.
 */
export async function resolveCommandForSpawn(cmdName: string): Promise<ResolvedCommand | null> {
  const found = await findInPath(cmdName)
  if (!found) return null

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(found)) {
    try {
      const content = await fs.readFile(found, 'utf8')
      const match = /"%dp0%\\([^"]+\.js)"/i.exec(content)
      if (match) {
        const jsPath = path.resolve(path.dirname(found), match[1])
        if (await isFileExecutable(jsPath)) {
          const bundledNode = path.join(path.dirname(found), 'node.exe')
          const nodeExe = (await isFileExecutable(bundledNode)) ? bundledNode : process.execPath
          return { command: nodeExe, prefixArgs: [jsPath] }
        }
      }
    } catch {
      // Fall through to cmd.exe wrapper
    }
    return { command: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/c', found] }
  }

  return { command: found, prefixArgs: [] }
}

export function execProcess(
  resolved: ResolvedCommand,
  args: string[],
  options: {
    cwd: string
    stdin?: string
    timeoutMs: number
    stopOnOutput?: string
    env?: Record<string, string | undefined>
    signal?: AbortSignal
    maxBytes?: number
  }
): Promise<ProcessExecResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CommandExecError('Operation cancelled.'))
      return
    }

    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        PAGER: 'cat',
        GIT_TERMINAL_PROMPT: '0',
        GH_PROMPT_DISABLED: '1',
        GLAB_NO_PROMPT: '1',
        ...(options.env ?? {})
      }
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let outTextSoFar = ''
    const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    let settled = false
    let earlyStopped = false

    const cleanup = () => {
      clearTimeout(timer)
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort)
      }
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      child.kill()
      reject(new CommandExecError('Operation cancelled.'))
    }

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      child.kill()
      reject(
        new CommandExecError(
          `Command timed out after ${Math.round(options.timeoutMs / 1000)} seconds.`
        )
      )
    }, options.timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes < maxBytes) {
        outChunks.push(chunk)
        outBytes += chunk.length
      }
      if (options.stopOnOutput && !earlyStopped) {
        outTextSoFar += chunk.toString('utf8')
        if (outTextSoFar.includes(options.stopOnOutput)) {
          earlyStopped = true
          child.kill()
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        errChunks.push(chunk)
        errBytes += chunk.length
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new CommandExecError(`Failed to start process: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        exitCode: earlyStopped ? 0 : (code ?? 1)
      })
    })

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8')
    }
    if (!options.stopOnOutput) {
      child.stdin.end()
    }
  })
}

export function redactSecrets(input: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = String(input || '')
  for (const s of secrets) {
    if (s && s.length >= 6) {
      out = out.split(s).join('[REDACTED]')
    }
  }
  out = out.replace(/(Authorization\s*:\s*(?:Bearer|token|Basic)\s+)[^\s\r\n'"]+/gi, '$1[REDACTED]')
  out = out.replace(/(PRIVATE-TOKEN\s*:\s*)[^\s\r\n'"]+/gi, '$1[REDACTED]')
  out = out.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[REDACTED]@')
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
  return out
}
