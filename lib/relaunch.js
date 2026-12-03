// Detached helper: wait for the old supervisor to release the control port,
// then start a fresh one. Used by the "restart management page" button.
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const supervisor = process.argv[2]
const cwd = process.argv[3]

if (supervisor) {
  await delay(1800)
  const child = spawn(process.execPath, [supervisor], {
    cwd: cwd || undefined,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  })
  child.unref()
}
process.exit(0)
