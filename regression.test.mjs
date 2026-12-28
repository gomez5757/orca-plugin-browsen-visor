import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
const src = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8')
const activePanels = new Set()
let handler
const timers = []
const env = {
  orca: { panels: { handle: (k, h) => { handler = h } } }, activePanels,
  idleCloseTimer: null, peer: true, watchedTabId: null, pushUiSnapshot() {},
  normalizeClientLocales: () => null, scheduleIdleDisconnect() {}, clearTimeout() {},
  setTimeout: fn => timers.push(fn)
}
runInNewContext(src.slice(src.indexOf("orca.panels.handle('lease'"), src.indexOf("orca.panels.handle('tick'")), env)
const controller = new AbortController()
const ctx = { panel: { id: 'a' }, signal: controller.signal }
const first = handler({}, ctx)
const second = handler({}, ctx)
timers[0]()
await first
assert.equal(activePanels.size, 1)
controller.abort()
await second
assert.equal(activePanels.size, 0)
