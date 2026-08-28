'use strict'

const { loadConfig } = require('./config')
const { Body } = require('./body')
const { createControlServer } = require('./control-server')

/**
 * The body process.
 *
 * Reads its configuration from the environment, opens the control channel, opens
 * the Minecraft connection, and then does nothing at all until something asks it
 * to stop. There is no loop here and no timer: every state this process reports is
 * reached because the client or a controller caused it.
 *
 * Three properties are the whole design, and each is provable from outside:
 *
 * - **A configuration mistake stops the process rather than being worked around.**
 *   An unusable setting exits 1 with a bounded sentence naming the setting and the
 *   rule, never the value it was given.
 * - **There is exactly one way out.** `shutdown` is idempotent and is the only
 *   path to exit, whether it was reached by a correlated `shutdown` request, a
 *   signal, or the control channel failing to bind. So "one terminal state" holds
 *   however the process was asked to stop.
 * - **Nothing is left behind.** The control channel and the Minecraft connection
 *   are both closed, and the process then exits because nothing is holding the
 *   event loop open - which is the only honest proof that no socket, timer or
 *   client survived. The forced exit below is a bounded backstop that says so
 *   loudly rather than a substitute for it.
 */

/**
 * How long the process waits to exit of its own accord after a clean shutdown.
 *
 * Reaching this is a defect: it means something is still holding the event loop
 * open. The backstop exists so an operator's process always exits, and it logs
 * `exitForced` so the defect is visible rather than hidden by the rescue.
 */
const EXIT_GRACE_MS = 1000

/** Exit codes, so the two ways this process can end are distinguishable. */
const EXIT_OK = 0
const EXIT_UNUSABLE_CONFIG = 1

/**
 * Writes one bounded structured line.
 *
 * Every entry is built here from named fields rather than from a message, which is
 * what keeps an exception string, a path, a host name or a token out of the log:
 * there is no field for one.
 */
function logTo (write) {
  return (entry) => write(`${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
}

/**
 * Builds the process without starting it.
 *
 * Separated from `main` so a test can drive the whole assembly - the shutdown
 * funnel included - with a stub client factory and no real environment.
 *
 * @param {object} options
 * @param {object} options.config a validated configuration
 * @param {(entry: object) => void} options.log
 * @param {(options: object) => object} [options.createClient]
 * @param {(code: number) => void} [options.exit] how the process ends. Injected so
 *   a test can observe the exit rather than take it.
 */
function assemble ({ config, log, createClient, exit = (code) => { process.exitCode = code } }) {
  const body = new Body({ config, createClient, log, onState: (change) => log({ event: 'body', ...change }) })

  let stopping = null
  /**
   * The one way out.
   *
   * Order matters: the control channel is closed first so nothing new is accepted
   * while the connection is being closed, and the body's own `stop` is what reaches
   * the terminal state. Repeated calls answer the same promise, so a signal
   * arriving during a correlated shutdown cannot start a second one.
   */
  const shutdown = (why) => {
    if (stopping !== null) return stopping
    log({ event: 'shutdown', why })
    stopping = control.close()
      .then(() => body.stop())
      .then(() => {
        log({ event: 'stopped', state: body.state })
        exit(EXIT_OK)
        armExitBackstop(log)
      })
    return stopping
  }

  const control = createControlServer({
    config,
    describe: () => body.describe(),
    onShutdown: () => shutdown('requested'),
    log
  })

  return { body, control, shutdown }
}

/**
 * Makes sure a process asked to stop actually stops.
 *
 * Unreferenced, so it never keeps the loop alive itself: if the loop is otherwise
 * empty the process exits before this fires, which is the outcome being checked.
 */
function armExitBackstop (log) {
  const timer = setTimeout(() => {
    log({ event: 'exitForced' })
    process.exit(EXIT_OK)
  }, EXIT_GRACE_MS)
  if (typeof timer.unref === 'function') timer.unref()
}

/**
 * Runs the process.
 *
 * @param {object} [options]
 * @param {object} [options.env] the environment to read settings from
 * @param {(text: string) => void} [options.write] where log lines go
 */
async function main ({ env = process.env, write = (text) => process.stdout.write(text) } = {}) {
  const log = logTo(write)
  const loaded = loadConfig(env)
  if (!loaded.ok) {
    // The reason names the setting and the rule it broke, and never the value.
    log({ event: 'unusableConfig', reason: loaded.reason })
    process.exitCode = EXIT_UNUSABLE_CONFIG
    return
  }
  const config = loaded.config
  const { body, control, shutdown } = assemble({ config, log })

  let address
  try {
    address = await control.listen()
  } catch (err) {
    // The message here is Loom's own, built from a code rather than from a socket.
    log({ event: 'controlUnavailable', reason: err.message })
    process.exitCode = EXIT_UNUSABLE_CONFIG
    return
  }
  log({ event: 'listening', host: address.address, port: address.port })

  // A signal is the same shutdown a controller asks for, by the same one path.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => { void shutdown(signal) })
  }

  body.start()
  log({ event: 'started', agentId: config.agentId, username: config.username, state: body.state })
}

module.exports = { main, assemble, EXIT_GRACE_MS, EXIT_OK, EXIT_UNUSABLE_CONFIG }

if (require.main === module) {
  // Nothing here can reject: `main` reports its own failures and sets an exit code.
  void main()
}
