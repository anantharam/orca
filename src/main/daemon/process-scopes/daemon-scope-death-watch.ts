import { spawnProcess } from '@orca/process-host'
import type { ChildProcess } from 'node:child_process'
import type { ProcessSpec } from '@orca/process-host/process-spec'
import { isTerminalHostScopeUnit } from './terminal-host-scope'

// The pipe closes even on SIGKILL; a live/reused owner PID always vetoes cleanup.
const SCOPE_DEATH_WATCH_SCRIPT = `
trap '' TERM
host_scope=
while IFS= read -r line; do
  host_scope="$line"
done
attempt=0
while [ -d "/proc/$1" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 50 ] || exit 0
  sleep 0.1 || exit 0
done
owned=
while IFS= read -r cgroup; do
  case "$cgroup" in
    0::*"/$2"|*:name=systemd:*"/$2") owned=1 ;;
  esac
done < /proc/self/cgroup
[ "$owned" = 1 ] || exit 0
case "$host_scope" in
  orca-terminal-host-*.scope) systemctl --user --no-block stop "$host_scope" ;;
esac
exec systemctl --user --no-block stop "$2"
`

type ScopeDeathWatchOptions = {
  /** Stopping the owned daemon scope also reaps its bound terminal slice. */
  daemonScope: string | null
  log: (event: string, details?: Record<string, unknown>) => void
  spawn?: (spec: ProcessSpec) => ChildProcess
}

export function startDaemonScopeDeathWatch(options: ScopeDeathWatchOptions): ChildProcess | null {
  const { daemonScope: unit, log } = options
  if (!unit) {
    return null
  }
  const env = { ...process.env }
  delete env.DBUS_SESSION_BUS_ADDRESS
  try {
    const child = (options.spawn ?? spawnProcess)({
      program: '/bin/sh',
      args: ['-c', SCOPE_DEATH_WATCH_SCRIPT, 'orca-daemon-scope-watch', String(process.pid), unit],
      env,
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    child.on('error', (error) => log('scope-death-watch-error', { message: error.message }))
    child.stdin?.on('error', (error: Error) =>
      log('scope-death-watch-pipe-error', { message: error.message })
    )
    child.on('exit', (code, signal) => {
      child.stdin?.destroy()
      log('scope-death-watch-exit', { code, signal })
    })
    child.unref()
    return child
  } catch (error) {
    log('scope-death-watch-error', { message: String(error) })
    return null
  }
}

export function updateDaemonScopeDeathWatchHost(
  watch: ChildProcess | null,
  hostScope: string | null
): void {
  const stdin = watch?.stdin
  if (!stdin || stdin.destroyed || !stdin.writable) {
    return
  }
  const value = hostScope && isTerminalHostScopeUnit(hostScope) ? hostScope : ''
  try {
    stdin.write(`${value}\n`)
  } catch {
    // Pipe errors are logged by the error listener attached at spawn.
  }
}
