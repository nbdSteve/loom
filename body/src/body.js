'use strict'

/**
 * The body process: one persistent Mineflayer player, and the bounded control
 * server a controller drives its lifecycle over.
 *
 * This module is the whole process apart from its entry point. It is deliberately
 * **policy-free**: it chooses no meal, no threat, no resource, no target, no route
 * and no fight, it registers no gameplay tick listener, and it never decides to
 * reconnect. Everything here is either Mineflayer core lifecycle synchronisation
 * or the control server, and nothing else belongs in it - the mind above the wire
 * owns every choice, and a body that quietly made one would be a second mind.
 *
 * Five properties are load-bearing rather than stylistic:
 *
 * - **A lifecycle state is observed, never inferred from one event.** Mineflayer
 *   reaches `login` and `death` without ever reaching `spawn` when a body logs in
 *   already dead, so a process that waited on `spawn` alone would sit in
 *   `connecting` for the whole of a dead reconnect and report a lie. Each of the
 *   seven states has its own trigger and `death` is one of them.
 * - **Nothing but a literal loopback address is accepted, to bind or to connect.**
 *   A name such as `localhost` is refused rather than resolved: what it means is
 *   whatever the host's resolver last said, so a loopback promise checked against a
 *   name is not a promise at all.
 * - **`respawn` is set to `false` explicitly.** Mineflayer defaults it to *true*,
 *   which would put a gameplay decision - come back to life, here, now - inside a
 *   process whose whole purpose is to make none. `body.test.js` pins the option
 *   rather than trusting the default to stay put.
 * - **Every frame is refused with a closed code and bounded ids, and the bounds are
 *   the protocol's own.** This module adds only the bounds a *socket* needs, which
 *   `protocol.js` cannot state because it has no socket: how long an unterminated
 *   line may grow, how many connections may be admitted, how many request ids one
 *   connection may be remembered for, how many refusals a connection may earn, and
 *   how long a silent one may hold.
 * - **Shutdown is deterministic and idempotent.** `stop` returns the same promise
 *   however often it is called, the terminal state is emitted exactly once, and the
 *   response to a correlated shutdown is flushed before its socket is destroyed -
 *   so a controller learns the process is stopping from the wire rather than from
 *   its connection dropping.
 */

const net = require('node:net')
const { performance } = require('node:perf_hooks')

const {
  LIFECYCLE_STATES,
  MAX_FRAME_BYTES,
  handshakeAccepted,
  isControlId,
  isUsername,
  decodeRequest,
  encodeResponse,
  refusal,
  shutdownAccepted,
  statusReport
} = require('./protocol')

/** Every frame this generation ends with, and the byte a reader splits on. */
const FRAME_TERMINATOR = '\n'

/** Most control connections the process admits at once. */
const MAX_CONTROL_CONNECTIONS = 32

/**
 * Most request ids one control connection is remembered for.
 *
 * This is what bounds "outstanding requests" on a wire whose answers are
 * synchronous: nothing can be in flight here, so the unbounded thing is the *set*
 * a duplicate is detected against. Past this bound a further id is refused as
 * `tooManyRequests` and never recorded, so duplicate detection stays exact for
 * every id the process did accept and a controller cannot make the set grow by
 * asking often enough.
 */
const MAX_TRACKED_REQUESTS = 64

/**
 * Most refusals one control connection may earn before it is closed.
 *
 * A malformed frame costs a parse and a short write, so a flood of them is cheap
 * rather than free - and a peer sending nothing this process can read is not a
 * controller. The connection is closed rather than the process stopped, because
 * one bad channel is not a reason to abandon a live player.
 */
const MAX_REFUSALS_PER_CONNECTION = 8

/**
 * How long a control connection may say nothing before it is closed.
 *
 * This is the one place the protocol's `timeout` code is earned: a socket that
 * opens and then holds is indistinguishable from a controller that has gone away,
 * and every admitted handle needs a bounded lifetime. The socket's own idle timer
 * does the counting, so nothing is left behind when it fires.
 */
const CONTROL_IDLE_MS = 30_000

/** What this module says when it will not start. Never carries a value. */
const UNCONFIGURED = 'the loom body refuses this configuration'

/**
 * The reason a stopping body gives for ending its connection.
 *
 * This is Mineflayer's own default, stated here because the function that supplies
 * it - `bot.quit` - is not available for the whole of a connecting body's life. See
 * `quitBot`.
 */
const QUIT_REASON = 'disconnect.quitting'

/** Every field a configuration can be refused for, as a closed set. */
const CONFIGURATION_FIELDS = Object.freeze([
  'agentId',
  'username',
  'minecraftHost',
  'minecraftPort',
  'controlHost',
  'controlPort'
])

class ConfigurationRefusal extends Error {
  constructor (field) {
    super(`${UNCONFIGURED}: ${field}`)
    this.name = 'ConfigurationRefusal'
  }
}

/** Highest port a socket can be asked for. */
const MAX_PORT = 65535

/** Whether `host` is a literal loopback address rather than a name for one. */
function isLoopbackAddress (host) {
  if (typeof host !== 'string') return false
  if (host === '::1') return true
  return net.isIP(host) === 4 && host.split('.')[0] === '127'
}

/** Whether `port` is a port a socket can actually be asked for. */
function isPort (port) {
  return Number.isInteger(port) && port >= 1 && port <= MAX_PORT
}

/**
 * The configuration this process will run, or a bounded throw naming the one field
 * it refused.
 *
 * The message carries the field's name from `CONFIGURATION_FIELDS` and never the
 * value, because a refused value is exactly the kind of thing - a path, a host
 * name, a token someone put in the wrong variable - that must not reach a log.
 */
function checkedConfiguration ({ agentId, username, minecraft, control }) {
  const refuse = (field) => {
    throw new ConfigurationRefusal(field)
  }
  if (!isControlId(agentId)) refuse('agentId')
  if (!isUsername(username)) refuse('username')
  if (!isLoopbackAddress(minecraft?.host)) refuse('minecraftHost')
  if (!isPort(minecraft?.port)) refuse('minecraftPort')
  if (!isLoopbackAddress(control?.host)) refuse('controlHost')
  if (!isPort(control?.port)) refuse('controlPort')
  return {
    agentId,
    username,
    minecraft: { host: minecraft.host, port: minecraft.port, version: minecraft.version },
    control: { host: control.host, port: control.port }
  }
}

/**
 * The Mineflayer options this process runs a body with, and the only ones it runs
 * it with.
 *
 * Three of them are decisions rather than settings. `auth: 'offline'` is why no
 * credential is embedded anywhere in this package: the only server this process
 * will connect to is a loopback one in offline mode. `respawn: false` keeps the
 * decision to come back to life outside a policy-free process. `hideErrors: true`
 * stops Mineflayer printing a raw transport error, which is unbounded text that
 * has carried a local path before now; this process reports the bounded `failed`
 * state instead, which is the whole of what a controller needs.
 */
function botOptionsFor ({ username, minecraft }) {
  const options = {
    host: minecraft.host,
    port: minecraft.port,
    username,
    auth: 'offline',
    respawn: false,
    hideErrors: true
  }
  // Only when asked for: Mineflayer negotiates the version itself otherwise, and an
  // explicit `undefined` is a claim about a field this process was not configured for.
  if (minecraft.version !== undefined) options.version = minecraft.version
  return options
}

/**
 * A body process, not yet started.
 *
 * `createBot` and `now` are injected so every lifecycle transition, every bound and
 * the whole of shutdown are provable without a Minecraft server and without a
 * clock: the tests drive a fake bot that emits exactly the events Mineflayer emits.
 * `onState` is called once per transition with a state from `LIFECYCLE_STATES` and
 * nothing else, so a caller can log a life without being handed anything unbounded.
 */
function createBody (options) {
  const configuration = checkedConfiguration(options)
  const { agentId, username, control } = configuration
  const createBot = options.createBot
  const now = options.now ?? (() => performance.now())
  const onState = options.onState ?? (() => {})
  // Injected for the same reason the clock is: a bound is only proven by being reached.
  const idleMs = options.idleMs ?? CONTROL_IDLE_MS

  const startedAt = now()
  let state = 'connecting'
  let stateSince = startedAt
  let requestsHandled = 0
  let bot
  let stopped
  let rejectStart
  // Set the moment a shutdown is accepted, which is *before* anything is torn down:
  // a controller that pipelined another request behind its shutdown is refused rather
  // than served, and gets that refusal on the socket it is still holding.
  let closing = false
  const sockets = new Set()
  const server = net.createServer({ allowHalfOpen: false }, (socket) => accept(socket))
  server.on('error', failControlServer)

  /**
   * Moves to `next`, unless the process is already stopping.
   *
   * `stopping` is terminal on purpose: a bot's `end` arrives *because* the process
   * is shutting down, and a state that moved on afterwards would report
   * `disconnected` as the last thing a controller ever heard - a body that dropped
   * rather than one that was asked to stop.
   */
  function transition (next) {
    if (state === 'stopping' || state === next) return
    state = next
    stateSince = now()
    onState(next)
  }

  /** The three numbers a status report carries, measured together. */
  function snapshot () {
    const sampledAt = now()
    const uptimeMs = Math.max(0, Math.trunc(sampledAt - startedAt))
    return {
      state,
      // Never more than the uptime, which is the coherence rule the protocol
      // enforces: the process has been in this state for part of its own life.
      stateMs: Math.min(uptimeMs, Math.max(0, Math.trunc(sampledAt - stateSince))),
      uptimeMs,
      requestsHandled
    }
  }

  function failControlServer (failure) {
    if (rejectStart !== undefined) {
      const reject = rejectStart
      rejectStart = undefined
      reject(failure)
      return
    }
    transition('failed')
    stop()
  }

  /**
   * Subscribes to the five Mineflayer events a lifecycle is made of, and to nothing
   * else.
   *
   * `death` is not folded into anything: a body can log in already dead and reach
   * `login` then `death` without ever reaching `spawn`, so death is its own trigger
   * rather than a thing that happens to a ready body. Nothing here is a tick
   * listener, and nothing reacts to a death or a disconnection by acting in the
   * world - what to do about either is the controller's to say.
   */
  function follow (created) {
    created.on('login', () => transition('loggedIn'))
    created.on('spawn', () => transition('ready'))
    created.on('death', () => transition('dead'))
    created.on('end', () => transition('disconnected'))
    created.on('error', () => transition('failed'))
  }

  /** Binds the control channel. */
  async function startControl () {
    await new Promise((resolve, reject) => {
      rejectStart = reject
      // Bound to a literal loopback address, checked above: this channel is the
      // process's whole control surface and must not be reachable off the host.
      try {
        server.listen({ host: control.host, port: control.port }, () => {
          rejectStart = undefined
          resolve()
        })
      } catch (failure) {
        rejectStart = undefined
        reject(failure)
      }
    })
    return { control: server.address() }
  }

  /** Opens the Minecraft connection after the control channel is bound. */
  function startClient () {
    const launch = createBot ?? require('mineflayer').createBot
    bot = launch(botOptionsFor(configuration))
    follow(bot)
  }

  /** Starts both process channels in their required order. */
  async function start () {
    const started = await startControl()
    startClient()
    return started
  }

  /**
   * Stops, once, whatever else is happening.
   *
   * The order is the contract: no new work is accepted, then the Minecraft
   * connection and the control channel are closed, then the promise settles. The
   * terminal state is emitted by the first transition, so a repeated call reports
   * nothing a second time and hands back the same promise rather than closing
   * anything twice.
   *
   * `stopped` is in place *before* that transition is announced, because a listener
   * may answer `stopping` by stopping again - the entry point does exactly that, to
   * exit - and a re-entrant call has to be handed this same promise. Announced first,
   * it would see no promise yet and close everything a second time.
   */
  function stop () {
    if (stopped !== undefined) return stopped
    closing = true
    let settle
    stopped = new Promise((resolve) => { settle = resolve })
    transition('stopping')
    settle((async () => {
      // Closed before the sockets so nothing new is accepted while the open ones
      // are still being flushed.
      const closed = new Promise((resolve) => server.close(() => resolve()))
      for (const socket of [...sockets]) closeSocket(socket)
      quitBot()
      await closed
    })())
    return stopped
  }

  /**
   * Ends the Minecraft connection without letting its own failure become this
   * process's.
   *
   * `bot.end` and not `bot.quit`, which is the obvious call and the wrong one:
   * `quit` is a *plugin* function (`mineflayer/lib/plugins/kick.js`) injected once a
   * client is far enough in to run plugins, while `end` is defined on the bot at
   * construction. A body stopped while still connecting - which is every body whose
   * server is not there - therefore had no `quit` to call at all, so nothing ended
   * its socket and the process it was stopping stayed alive. All `quit` adds is a
   * default reason, which `QUIT_REASON` states instead.
   *
   * The lifecycle listeners are deliberately **left attached**. `transition` is
   * terminal at `stopping`, so none of them can report anything after this, and
   * removing them takes Mineflayer's own error listener with them - after which a
   * client error arriving later is emitted on an emitter with no listeners, which is
   * an uncaught exception rather than a disconnection.
   *
   * A client already ended throws, and that is the ordinary case on the disconnect
   * and error paths - the connection this is closing is the one that just went away.
   * Nothing is logged, because the only thing to log would be the transport's own
   * unbounded text.
   */
  function quitBot () {
    if (bot === undefined) return
    try {
      bot.end(QUIT_REASON)
    } catch {}
  }

  /**
   * Flushes whatever is queued on `socket`, then closes it.
   *
   * `end`'s callback fires once every byte has reached the operating system, so the
   * response to a correlated shutdown is on the wire before the handle goes - which
   * is the difference between a controller reading `stopping` and a controller
   * watching its connection drop and having to guess.
   */
  function closeSocket (socket) {
    if (socket.destroyed || socket.writableEnded) return
    socket.end(() => socket.destroy())
  }

  /** Takes one control connection, with every per-connection bound it has. */
  function accept (socket) {
    const session = { pending: '', seen: new Set(), refusals: 0, handshaken: false }
    socket.setNoDelay(true)
    socket.on('error', () => closeSocket(socket))
    socket.on('close', () => sockets.delete(socket))
    if (sockets.size >= MAX_CONTROL_CONNECTIONS) {
      refuse(socket, session, { code: 'tooManyRequests', close: true })
      return
    }
    sockets.add(socket)
    socket.setTimeout(idleMs)
    socket.on('timeout', () => {
      // A silent peer is refused with the protocol's own word for it, rather than
      // dropped, so a controller that is merely slow learns why its channel closed.
      write(socket, refusal({ agentId, code: 'timeout' }))
      closeSocket(socket)
    })
    // A control channel is not a reason to fail: a peer that resets its connection
    // has said nothing about the player.
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => receive(socket, session, chunk))
  }

  /**
   * Reads whatever arrived, one complete frame at a time.
   *
   * The unterminated remainder is bounded as well as each finished line, because a
   * peer that never sends a newline is the one case a per-frame bound cannot see:
   * before this the buffer was the flood's to size.
   *
   * A shutdown is carried out *after* this drain rather than inside the frame that
   * asked for it, so everything a controller had already sent is answered - the
   * shutdown with its acceptance, whatever it pipelined behind it with
   * `shuttingDown` - before the socket the answers go on is closed.
   */
  function receive (socket, session, chunk) {
    session.pending += chunk
    let terminator = session.pending.indexOf(FRAME_TERMINATOR)
    while (terminator !== -1) {
      const line = session.pending.slice(0, terminator)
      session.pending = session.pending.slice(terminator + 1)
      if (!handle(socket, session, line)) break
      terminator = session.pending.indexOf(FRAME_TERMINATOR)
    }
    if (!closing && Buffer.byteLength(session.pending) > MAX_FRAME_BYTES) {
      refuse(socket, session, { code: 'frameTooLarge' })
    }
    if (closing) stop()
  }

  /**
   * Answers one frame. Returns false once the connection is finished with, so a
   * flood stops being read rather than being answered to the end of its buffer.
   */
  function handle (socket, session, line) {
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
      return refuse(socket, session, { code: 'frameTooLarge' })
    }
    const verdict = decodeRequest(line)
    if (!verdict.ok) {
      return refuse(socket, session, { code: verdict.code, requestId: verdict.requestId })
    }
    const { op, requestId } = verdict.request
    // A frame for another agent is not this body's to answer, and answering it would
    // let a controller drive the wrong player through the right socket.
    if (verdict.request.agentId !== agentId) {
      return refuse(socket, session, { code: 'wrongAgent', requestId })
    }
    if (session.seen.has(requestId)) {
      return refuse(socket, session, { code: 'duplicateRequestId', requestId })
    }
    if (session.seen.size >= MAX_TRACKED_REQUESTS) {
      return refuse(socket, session, { code: 'tooManyRequests', requestId })
    }
    session.seen.add(requestId)
    requestsHandled += 1
    return answer(socket, session, op, requestId)
  }

  /**
   * The three operations of this generation.
   *
   * `shuttingDown` is settled first, because a process that has begun stopping has
   * nothing true to say about a handshake or a status. The handshake gate is next: a
   * status or a shutdown from a peer that has not agreed the protocol generation is
   * a controller acting on a guess.
   */
  function answer (socket, session, op, requestId) {
    if (closing) {
      return refuse(socket, session, { code: 'shuttingDown', requestId })
    }
    if (op === 'handshake') {
      session.handshaken = true
      return write(socket, handshakeAccepted({ requestId, agentId, state, username }))
    }
    if (!session.handshaken) {
      return refuse(socket, session, { code: 'handshakeRequired', requestId })
    }
    if (op === 'status') {
      const { stateMs, uptimeMs } = snapshot()
      return write(socket, statusReport({
        requestId,
        agentId,
        state,
        uptimeMs,
        stateMs,
        requestsHandled
      }))
    }
    // shutdown: answered before anything closes, so the last thing on the wire is
    // the process saying it is stopping rather than the wire going quiet. `receive`
    // carries the stop out once it has drained what the controller already sent.
    closing = true
    return write(socket, shutdownAccepted({ requestId, agentId }))
  }

  /**
   * Refuses one frame, and closes the connection once it has earned enough
   * refusals. Returns whether the connection is still worth reading.
   */
  function refuse (socket, session, { code, requestId, close = false }) {
    write(socket, refusal({ requestId, agentId, code }))
    session.refusals += 1
    if (close || code === 'frameTooLarge' || session.refusals >= MAX_REFUSALS_PER_CONNECTION) {
      closeSocket(socket)
      return false
    }
    return true
  }

  /**
   * Writes one frame, if there is still a socket to write it to.
   *
   * Encoding goes through the protocol's own checked encoder, so a frame this
   * process would not read back is never written - which is what keeps an id it
   * echoes bounded even on the refusal paths.
   */
  function write (socket, frame) {
    if (socket.destroyed || socket.writableEnded) return true
    socket.write(encodeResponse(frame) + FRAME_TERMINATOR)
    return true
  }

  return { start, startControl, startClient, stop, snapshot, state: () => state, agentId, username }
}

module.exports = {
  CONTROL_IDLE_MS,
  LIFECYCLE_STATES,
  MAX_CONTROL_CONNECTIONS,
  MAX_REFUSALS_PER_CONNECTION,
  MAX_TRACKED_REQUESTS,
  CONFIGURATION_FIELDS,
  ConfigurationRefusal,
  botOptionsFor,
  createBody,
  isLoopbackAddress
}
