import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { removeChromiumDisabledSessionBus } from '../../pty/shell-startup/chromium-session-bus-env'
import {
  DAEMON_SCOPE_UNIT_PREFIX,
  cgroupPathFromProc,
  scopeUnitFromCgroupPath
} from './daemon-cgroup-scope'

export const TERMINAL_HOST_SCOPE_UNIT_PREFIX = 'orca-terminal-host-'

export function terminalHostScopeUnitName(id: string): string {
  return `${TERMINAL_HOST_SCOPE_UNIT_PREFIX}${id.replace(/[^A-Za-z0-9:_.-]/g, '-')}.scope`
}

export function buildTerminalHostScopeLaunchSpec(
  program: string,
  args: string[],
  id: string,
  env: NodeJS.ProcessEnv
): { program: string; args: string[]; env: NodeJS.ProcessEnv } {
  const scopeEnv = { ...env }
  removeChromiumDisabledSessionBus(scopeEnv)
  return {
    program: 'systemd-run',
    args: [
      '--user',
      '--scope',
      `--unit=${terminalHostScopeUnitName(id)}`,
      '--property=TimeoutStopSec=5s',
      '--property=TasksMax=infinity',
      '--collect',
      '--quiet',
      '--',
      program,
      ...args
    ],
    env: scopeEnv
  }
}

export function isDaemonScopeUnit(unit: string | null): boolean {
  return unit?.startsWith(DAEMON_SCOPE_UNIT_PREFIX) === true && unit.endsWith('.scope')
}

export function isTerminalHostScopeUnit(unit: string | null): boolean {
  return unit?.startsWith(TERMINAL_HOST_SCOPE_UNIT_PREFIX) === true && unit.endsWith('.scope')
}

export async function readProcessCgroup(pid: number, procRoot = '/proc'): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null
  }
  try {
    return await readFile(join(procRoot, String(pid), 'cgroup'), 'utf8')
  } catch {
    return null
  }
}

export async function readProcessScopeUnit(
  pid: number,
  procRoot = '/proc'
): Promise<string | null> {
  const cgroup = await readProcessCgroup(pid, procRoot)
  if (cgroup === null) {
    return null
  }
  const path = cgroupPathFromProc(cgroup)
  return path ? scopeUnitFromCgroupPath(path) : null
}

export function createTerminalHostScopeController(deps: {
  setSliceHost: (scope: string | null) => void | Promise<void>
  updateDeathWatchHost: (scope: string | null) => void
}) {
  let controlledHostScope: string | null = null
  let handoverExporting = false
  let chain: Promise<void> = Promise.resolve()

  const applyControllerChange = async ({ hostPid }: { hostPid: number | null }): Promise<void> => {
    if (hostPid !== null) {
      const unit = await readProcessScopeUnit(hostPid)
      const nextScope = isTerminalHostScopeUnit(unit) ? unit : null
      controlledHostScope = nextScope
      await deps.setSliceHost(nextScope)
      if (!handoverExporting) {
        deps.updateDeathWatchHost(nextScope)
      }
      return
    }
    controlledHostScope = null
    handoverExporting = false
    await deps.setSliceHost(null)
    deps.updateDeathWatchHost(null)
  }

  return {
    onControllerChange: (change: { hostPid: number | null }) => {
      chain = chain.catch(() => {}).then(() => applyControllerChange(change))
      return chain
    },
    onHandoverExportChange: (exporting: boolean) => {
      handoverExporting = exporting
      deps.updateDeathWatchHost(exporting ? null : controlledHostScope)
    }
  }
}
