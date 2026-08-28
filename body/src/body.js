'use strict'

const mineflayer = require('mineflayer')

const { Lifecycle } = require('./lifecycle')

/**
 * One persistent Minecraft player, and nothing else.
 *
 * This is the whole of the Mineflayer surface Loom uses in this generation: open
 * a connection, translate the client's own lifecycle events into the seven states
 * `lifecycle.js` defines, and close the connection on request. It is deliberately
 * **policy-free** - it chooses no meal, no threat, no route, no target, and no
 * repeated work, and it registers no gameplay tick listener. What a body should do
 * is decided above this process; what a body *is* is decided here.
 *
 * Four decisions are load-bearing:
 *
 * - **`respawn: false` is stated explicitly, because Mineflayer defaults it to
 *   true.** Loom is permadeath, so a client that quietly puts the player back in
 *   the world would end the one property the whole run is measuring, and it would
 *   do so with nothing in any log to say it had happened. `bodyOptions` is
 *   exported and pinned by a test for exactly that reason.
 * - **Nothing waits for `spawn`.** Every state is reached by an event, so a body
 *   that logs in and dies without ever spawning - which is what a dead identity
 *   reconnecting in offline mode does - still reports `loggedIn` and then `dead`
 *   rather than hanging on a spawn that will never come. See `lifecycle.js`.
 * - **A shutdown is bounded and idempotent.** `stop` answers the same promise
 *   however many times it is called, asks the client to quit, and closes the
 *   socket itself if the server does not answer within the grace. Otherwise a
 *   server that accepts a quit and never replies would leave a Node process alive
 *   with nothing to say why.
 * - **Nothing the server or the client says is repeated.** A kick reason is
 *   server-authored text and an `Error` message from a socket routinely carries an
 *   address; both are reported as the fact that they happened, and an error by its
 *   `code` alone.
 */

/** Which client event means which state. Everything else is ignored. */
const LIFECYCLE_EVENTS = Object.freeze({
  /** The player is authenticated and in the world's player list. */
  login: 'loggedIn',
  /** The player has a position, health and surroundings. Also fires on a respawn. */
  spawn: 'ready',
  /** The player has no health. With `respawn: false` nothing here will undo it. */
  death: 'dead',
  /** The connection is gone, whichever side ended it. */
  end: 'disconnected'
})

/**
 * How long a shutdown waits for the server to acknowledge the quit.
 *
 * Generous next to a loopback round trip, and short enough that a process asked to
 * stop is gone long before an operator wonders whether it heard.
 */
const SHUTDOWN_GRACE_MS = 2000

/**
 * Exactly what Mineflayer is asked for.
 *
 * Exported rather than inlined so a test can read it without a server: these
 * options are the difference between a Loom body and an ordinary bot, and
 * `respawn` in particular is a default that must never drift back.
 */
function bodyOptions (config) {
  return {
    host: config.minecraftHost,
    port: config.minecraftPort,
    username: config.username,
    // No credential exists anywhere in this process. Offline mode is the only
    // supported form, and the server must be configured to match.
    auth: 'offline',
    // Mineflayer's default is true. Loom is permadeath; see the note above.
    respawn: false,
    // `false` asks Mineflayer to detect the server's version rather than guess.
    version: config.version ?? false
  }
}

class Body {
  /**
   * @param {object} options
   * @param {object} options.config a validated configuration
   * @param {(options: object) => object} [options.createClient] the Mineflayer
   *   client factory. Injected so every rule here is provable without a server.
   * @param {(entry: object) => void} [options.log] receives bounded, structured
   *   entries only: an event name, a state name, a socket code. Never a message.
   * @param {(change: object) => void} [options.onState] called once per state the
   *   body actually enters, never for a repeat and never for a refused move.
   */
  constructor ({ config, createClient = mineflayer.createBot, log = () => {}, onState = () => {} }) {
    this.config = config
    this.createClient = createClient
    this.log = log
    this.onState = onState
    this.lifecycle = new Lifecycle()
    this.client = null
    this.stopping = null
  }

  /** The reading the control channel reports. */
  describe () {
    return {
      state: this.lifecycle.state,
      uptimeMs: this.lifecycle.uptimeMs,
      stateMs: this.lifecycle.stateMs
    }
  }

  /** The state the body is in now. */
  get state () {
    return this.lifecycle.state
  }

  /**
   * Opens the connection.
   *
   * Returns nothing and waits for nothing: the body is `connecting` from the
   * moment it is built, and every later state arrives as an event. A factory that
   * throws is a failure of this body rather than of the process, so it is recorded
   * as `failed` rather than raised.
   */
  start () {
    if (this.client !== null || this.stopping !== null) return
    let client
    try {
      client = this.createClient(bodyOptions(this.config))
    } catch (err) {
      this.log({ event: 'clientRefused', code: err.code ?? 'unknown' })
      this.enter('failed')
      return
    }
    this.client = client
    for (const [event, state] of Object.entries(LIFECYCLE_EVENTS)) {
      client.on(event, () => this.enter(state))
    }
    // Reported by its code alone: an Error from a socket carries the address it
    // failed to reach, which is not this process's to write down.
    client.on('error', (err) => {
      this.log({ event: 'clientFailed', code: err?.code ?? 'unknown' })
      this.enter('failed')
    })
    // A kick is recorded as having happened. Its reason is server-authored text.
    client.on('kicked', () => this.log({ event: 'kicked' }))
  }

  /**
   * Closes the connection and reaches the one terminal state.
   *
   * Idempotent: every call answers the same promise, so a signal arriving while a
   * correlated shutdown is already running cannot start a second one.
   */
  stop () {
    if (this.stopping !== null) return this.stopping
    this.stopping = this.closeClient().then(() => {
      // Last, so the terminal state is entered once the socket is actually gone.
      this.enter('stopping')
    })
    return this.stopping
  }

  /** Asks the client to quit, and closes the socket itself if it will not. */
  closeClient () {
    const client = this.client
    this.client = null
    if (client === null) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        this.log({ event: 'quitTimedOut' })
        // `end` closes the socket from this side rather than asking the server to.
        try {
          client.end('loom-shutdown')
        } catch (err) {
          this.log({ event: 'endFailed', code: err?.code ?? 'unknown' })
        }
        done()
      }, SHUTDOWN_GRACE_MS)
      // Unreferenced so a pending grace can never be the reason the process stays
      // alive - the whole point of the bound is that the process gets to exit.
      if (typeof timer.unref === 'function') timer.unref()
      client.once('end', done)
      try {
        client.quit('loom-shutdown')
      } catch (err) {
        this.log({ event: 'quitFailed', code: err?.code ?? 'unknown' })
        done()
      }
    })
  }

  /**
   * Records a state the body has entered.
   *
   * A refused move is logged rather than raised: events arrive in whatever order a
   * server and a socket produce them, and an unexpected order is a fact about the
   * run. `stopping` is terminal, so a late `end` after a shutdown is refused here
   * rather than being guarded against at every listener.
   */
  enter (state) {
    const change = this.lifecycle.to(state)
    if (!change.moved) {
      this.log({ event: 'stateRefused', from: change.from, to: change.to, why: change.refusal })
      return
    }
    this.log({ event: 'state', from: change.from, to: change.to })
    this.onState(change)
  }
}

module.exports = { Body, bodyOptions, LIFECYCLE_EVENTS, SHUTDOWN_GRACE_MS }
