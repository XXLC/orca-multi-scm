import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export type ResolvedCommand = {
  command: string
  prefixArgs: string[]
  isCmdWrapper?: boolean
}

export type ProcessExecResult = {
  stdout: string
  stderr: string
  exitCode: number
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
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

export async function isFileReadable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return false
    await fs.access(filePath, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

export async function isFileExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    if (!stat.isFile()) return false
    if (process.platform !== 'win32') {
      await fs.access(filePath, fsConstants.X_OK)
    }
    return true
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
 * Safely validates arguments when Windows must invoke a .cmd/.bat file via cmd.exe.
 * Rejects newlines and unescaped shell metacharacters to prevent command injection.
 */
export function sanitizeCmdArgs(args: readonly string[]): string[] {
  const forbidden = /[\r\n&|<>^%!`"]/
  for (const arg of args) {
    if (forbidden.test(arg)) {
      throw new CommandExecError(
        'Cannot pass arguments containing shell metacharacters or newlines to a Windows .cmd/.bat wrapper. Install a native executable or pass large payloads via stdin.'
      )
    }
  }
  return [...args]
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
        if (await isFileReadable(jsPath)) {
          const bundledNode = path.join(path.dirname(found), 'node.exe')
          const nodeExe = (await isFileExecutable(bundledNode)) ? bundledNode : process.execPath
          return { command: nodeExe, prefixArgs: [jsPath], isCmdWrapper: false }
        }
      }
    } catch {
      // Fall through to cmd.exe wrapper
    }
    return {
      command: process.env.ComSpec || 'cmd.exe',
      prefixArgs: ['/d', '/c', found],
      isCmdWrapper: true
    }
  }

  return { command: found, prefixArgs: [], isCmdWrapper: false }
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
  const safeArgs = resolved.isCmdWrapper ? sanitizeCmdArgs(args) : args

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new CommandExecError('Operation cancelled.'))
      return
    }

    const child = spawn(resolved.command, [...resolved.prefixArgs, ...safeArgs], {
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
    let stdoutTruncated = false
    let stderrTruncated = false
    let markerWindow = ''
    const maxBytes = options.maxBytes ?? 4 * 1024 * 1024
    const markerWindowMax = options.stopOnOutput
      ? Math.max(4096, options.stopOnOutput.length * 4)
      : 0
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
        const remaining = maxBytes - outBytes
        outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        outBytes += Math.min(chunk.length, remaining)
        if (chunk.length > remaining) stdoutTruncated = true
      } else {
        stdoutTruncated = true
      }
      if (options.stopOnOutput && !earlyStopped) {
        markerWindow += chunk.toString('utf8')
        if (markerWindow.includes(options.stopOnOutput)) {
          earlyStopped = true
          child.kill()
        } else if (markerWindow.length > markerWindowMax) {
          markerWindow = markerWindow.slice(-markerWindowMax)
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        const remaining = maxBytes - errBytes
        errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        errBytes += Math.min(chunk.length, remaining)
        if (chunk.length > remaining) stderrTruncated = true
      } else {
        stderrTruncated = true
      }
    })

    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
        // Child exited early before reading stdin; let the close handler report exit status.
        return
      }
      if (settled) return
      settled = true
      cleanup()
      child.kill()
      reject(new CommandExecError(`Failed writing stdin to process: ${err.message}`))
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
        exitCode: earlyStopped ? 0 : (code ?? 1),
        stdoutTruncated,
        stderrTruncated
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
  out = out.replace(/(ssh:\/\/[^/\s:@]+:)[^/\s@]+@/gi, '$1[REDACTED]@')
  out = out.replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
  return out
}
