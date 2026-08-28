'use strict'

const net = require('node:net')

const { FrameReader, TOO_LONG } = require('./frames')
const { isLoopbackAddress } = require('./config')
const {
  decodeRequest,
  encodeLine,
  handshakeAccepted,
  statusReport,
  shutdownAccepted,
  refusal
} = require('./protocol')

/**
 * The bounded loopback control channel.
 *
 * The body process is the server here and a controller connects to it. Every
 * request is answered exactly once, every answer is a legal frame, and every way
 * a peer could make this process do unbounded work has a number attached to it.
 *
 * Four rules are load-bearing rather than stylistic:
 *
 * - **The bind address is checked at the bind, not only where configuration is
 *   parsed.** `loadConfig` already refuses a non-loopback address, but a
 *   configuration object can also be hand-built - by a test, or by a future call
 *   site - and a control channel reachable from the network is the one mistake
 *   here with consequences outside this machine. So `listen` refuses it again.
 * - **One answer per request id, for the life of the connection.** That is what
 *   makes a correlation id mean something, and it is checked as soon as an id is
 *   readable, before anything else about the frame is judged, because it is a rule
 *   about the channel rather than about the request.
 * - **A refusal at a bound is written immediately**, so it can arrive before the
 *   answers to requests queued ahead of it. Correlation is therefore by
 *   `requestId` and never by arrival order. A peer that pipelined more requests
 *   than the bound allows is the one that broke the contract, and answering each
 *   of them beats leaving some to time out.
 * - **Nothing from an exception reaches a frame or a log.** A socket failure is
 *   logged as its `code` alone; `err.message` from Node routinely carries an
 *   address or a path, and the protocol's `error` field cannot carry free text at
 *   all.
 */

/**
 * How many controllers may be connected at once.
 *
 * A body has one controller. The margin is for a reconnect racing the close of
 * the connection it replaces, not for fan-out.
 */
const MAX_CONTROL_CONNECTIONS = 4

/**
 * How many requests may be waiting to be handled on one connection.
 *
 * One write can carry many lines inside the frame cap, so this is what stops a
 * peer turning a single packet into unbounded queued work. It is a real bound
 * rather than a formality precisely because handling is deferred: draining on a
 * later turn of the event loop is what allows a queue to exist at all, and what
 * keeps the number meaningful when a later operation needs to await something.
 */
const MAX_OUTSTANDING_REQUESTS = 8

/**
 * How many answered request ids are remembered per connection.
 *
 * The window is bounded because an unbounded set is a memory leak whose size a
 * peer chooses. The cost is stated rather than hidden: after this many distinct
 * ids, the oldest is forgotten, and reusing it gets a fresh answer instead of
 * `duplicateRequestId`. A controller that numbers requests forward never meets it.
 */
const MAX_TRACKED_REQUEST_IDS = 64

/**
 * One controller's connection.
 *
 * Holds everything that is per-channel rather than per-process: the framing
 * buffer, whether the handshake has happened, which ids have been answered, and
 * the queue of requests waiting their turn.
 */
class ControlConnection {
  constructor (socket, server) {
    this.socket = socket
    this.server = server
    this.reader = new FrameReader()
    this.queue = []
    this.answered = new Set()
    this.handshook = false
    this.draining = false

    socket.setNoDelay(true)
    socket.setTimeout(server.config.idleTimeoutMs)
    socket.on('data', (chunk) => this.receive(chunk))
    socket.on('timeout', () => this.expire())
    socket.on('error', (err) => this.fail(err))
    socket.on('close', () => this.server.forget(this))
    socket.on('end', () => this.finish())
  }

  /** Whether the socket can still be written to. */
  get open () {
    return !this.socket.destroyed && this.socket.writable
  }

  /** Takes bytes off the wire and turns them into queued work. */
  receive (chunk) {
    for (const frame of this.reader.push(chunk)) {
      this.enqueue(frame)
    }
    this.drainSoon()
  }

  /** Queues one frame, or refuses it at the outstanding bound. */
  enqueue (frame) {
    if (this.queue.length >= MAX_OUTSTANDING_REQUESTS) {
      // Answered now rather than queued, since queueing it is the very thing the
      // bound forbids. Its id, if the frame carried a readable one, is what lets a
      // controller match this refusal to the request it belongs to.
      const decoded = frame.line === undefined ? {} : decodeRequest(frame.line)
      const requestId = decoded.ok ? decoded.request.requestId : decoded.requestId
      this.refuse('tooManyRequests', requestId)
      return
    }
    this.queue.push(frame)
  }

  /** Arranges to handle the queue on a later turn, at most one drain pending. */
  drainSoon () {
    if (this.draining || this.queue.length === 0) return
    this.draining = true
    setImmediate(() => {
      this.draining = false
      this.drain()
    })
  }

  /** Handles everything queued, in the order it arrived. */
  drain () {
    while (this.queue.length > 0 && this.open) {
      const frame = this.queue.shift()
      if (frame.unusable !== undefined) this.refuseUnusable(frame.unusable)
      else this.handle(frame.line)
    }
  }

  /** Answers a frame that never became a line. */
  refuseUnusable (kind) {
    // A line past the cap is the one unusable frame with its own code; anything
    // else - invalid UTF-8, or bytes that stopped mid-line - is a malformed frame.
    this.refuse(kind === TOO_LONG ? 'frameTooLarge' : 'malformedFrame')
    this.server.log({ event: 'frameRefused', kind })
  }

  /**
   * Answers one request line.
   *
   * The order of the gates is the design rather than convenience. The duplicate
   * rule comes first because it is the channel's own invariant and holds whatever
   * the frame turns out to say. `wrongAgent` comes next: a request addressed to
   * another agent is not this process's business, so nothing else about it is
   * worth judging. Then the handshake, because the channel is not open for
   * business until it has happened. Then the shutdown gate, which is what "stops
   * accepting new work" means, with `shutdown` itself exempt so that repeating it
   * stays idempotent.
   */
  handle (line) {
    const decoded = decodeRequest(line)
    const requestId = decoded.ok ? decoded.request.requestId : decoded.requestId

    if (requestId !== undefined && this.answered.has(requestId)) {
      return this.refuse('duplicateRequestId', requestId)
    }
    if (!decoded.ok) return this.refuse(decoded.code, requestId)

    const { op, agentId } = decoded.request
    if (agentId !== this.server.config.agentId) return this.refuse('wrongAgent', requestId)
    if (op !== 'handshake' && !this.handshook) return this.refuse('handshakeRequired', requestId)
    if (this.server.shuttingDown && op !== 'shutdown') return this.refuse('shuttingDown', requestId)

    return this.dispatch(op, requestId, agentId)
  }

  /** Carries out an operation that passed every gate. */
  dispatch (op, requestId, agentId) {
    const { state, uptimeMs, stateMs } = this.server.describe()
    if (op === 'handshake') {
      // Idempotent: a second handshake is answered exactly as the first was.
      this.handshook = true
      return this.respond(handshakeAccepted({
        requestId,
        agentId,
        state,
        username: this.server.config.username
      }))
    }
    if (op === 'status') {
      return this.respond(statusReport({
        requestId,
        agentId,
        state,
        uptimeMs,
        stateMs,
        // Excludes the request being answered, so the number is the count of
        // answers already written and needs no arithmetic to interpret.
        requestsHandled: this.server.requestsHandled
      }))
    }
    // The answer is written before anything is closed, so a controller learns the
    // shutdown was accepted rather than losing the channel mid-request.
    this.respond(shutdownAccepted({ requestId, agentId }))
    return this.server.beginShutdown()
  }

  /** Writes a refusal, with the request's id when the frame carried a readable one. */
  refuse (code, requestId) {
    this.server.log({ event: 'requestRefused', code })
    this.respond(refusal({ requestId, agentId: this.server.config.agentId, code }))
  }

  /** Writes one frame and remembers that its request has now been answered. */
  respond (frame) {
    if (!this.open) return
    this.socket.write(`${encodeLine(frame)}\n`)
    this.server.requestsHandled += 1
    if (frame.requestId !== undefined) this.remember(frame.requestId)
  }

  /** Records an answered id, forgetting the oldest once the window is full. */
  remember (requestId) {
    this.answered.add(requestId)
    if (this.answered.size <= MAX_TRACKED_REQUEST_IDS) return
    const oldest = this.answered.values().next()
    if (!oldest.done) this.answered.delete(oldest.value)
  }

  /** Closes a connection that has gone quiet, saying so before hanging up. */
  expire () {
    this.refuse('timeout')
    this.server.log({ event: 'connectionExpired' })
    this.socket.end()
  }

  /** Answers whatever was left half-written when the peer stopped sending. */
  finish () {
    const leftover = this.reader.end()
    if (leftover !== null) this.refuseUnusable(leftover.unusable)
    this.socket.end()
  }

  /** Reports a socket failure by its code alone and gives up on the connection. */
  fail (err) {
    this.server.log({ event: 'connectionFailed', code: err.code ?? 'unknown' })
    this.socket.destroy()
  }

  /** Drops the connection without waiting for the peer. */
  destroy () {
    this.queue = []
    this.socket.destroy()
  }
}

/**
 * Builds the control channel.
 *
 * @param {object} options
 * @param {object} options.config a validated configuration
 * @param {() => {state: string, uptimeMs: number, stateMs: number}} options.describe
 *   the body's current lifecycle reading. Supplied as a function so this module
 *   needs no Mineflayer import and no lifecycle of its own.
 * @param {() => void} options.onShutdown called at most once, when a correlated
 *   shutdown has been accepted and answered. Closing the Minecraft connection and
 *   this channel is the caller's to sequence; all this server does is stop
 *   accepting new work and say so.
 * @param {(entry: object) => void} [options.log] receives bounded, structured
 *   entries only - an event name, a refusal code, a socket code. Never a message.
 */
function createControlServer ({ config, describe, onShutdown, log = () => {} }) {
  const state = {
    config,
    describe,
    log,
    requestsHandled: 0,
    shuttingDown: false,
    connections: new Set(),
    forget (connection) {
      state.connections.delete(connection)
    },
    beginShutdown () {
      if (state.shuttingDown) return
      state.shuttingDown = true
      state.log({ event: 'shutdownRequested' })
      onShutdown()
    }
  }

  const server = net.createServer((socket) => {
    if (state.shuttingDown) return turnAway(socket, config, 'shuttingDown')
    if (state.connections.size >= MAX_CONTROL_CONNECTIONS) {
      state.log({ event: 'connectionRefused', code: 'tooManyRequests' })
      // The same code covers a connection and a request, because the fact is the
      // same one: the process is at a bound and has nothing to offer this peer.
      return turnAway(socket, config, 'tooManyRequests')
    }
    state.connections.add(new ControlConnection(socket, state))
  })

  return {
    /** Binds the channel, refusing any address that is not a loopback literal. */
    listen () {
      if (!isLoopbackAddress(config.controlHost)) {
        return Promise.reject(new Error('control host must be a loopback address literal'))
      }
      return new Promise((resolve, reject) => {
        const failEarly = (err) => reject(new Error(`control channel could not bind: ${err.code}`))
        server.once('error', failEarly)
        server.listen({ host: config.controlHost, port: config.controlPort, exclusive: true }, () => {
          server.removeListener('error', failEarly)
          server.on('error', (err) => log({ event: 'serverFailed', code: err.code ?? 'unknown' }))
          resolve(server.address())
        })
      })
    },

    /** Stops listening and drops every connection. Safe to call more than once. */
    close () {
      for (const connection of state.connections) connection.destroy()
      state.connections.clear()
      return new Promise((resolve) => {
        if (!server.listening) return resolve()
        server.close(() => resolve())
      })
    },

    /** What the channel is bound to, or null before it is listening. */
    address () {
      return server.address()
    },

    get requestsHandled () {
      return state.requestsHandled
    },

    get connectionCount () {
      return state.connections.size
    },

    get shuttingDown () {
      return state.shuttingDown
    }
  }
}

/** Refuses a connection that will not be served, saying why before closing it. */
function turnAway (socket, config, code) {
  socket.write(`${encodeLine(refusal({ agentId: config.agentId, code }))}\n`)
  socket.end()
}

module.exports = {
  createControlServer,
  MAX_CONTROL_CONNECTIONS,
  MAX_OUTSTANDING_REQUESTS,
  MAX_TRACKED_REQUEST_IDS
}
