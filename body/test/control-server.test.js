'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')

const {
  createControlServer,
  MAX_OUTSTANDING_REQUESTS,
  MAX_CONTROL_CONNECTIONS,
  MAX_TRACKED_REQUEST_IDS
} = require('../src/control-server')
const { MAX_FRAME_BYTES, PROTOCOL_VERSION } = require('../src/protocol')

const AGENT = 'agent-alpha'
const USERNAME = 'loom_alpha'

/**
 * How long a test waits for a frame before failing.
 *
 * Every wait is bounded on purpose: on the regressions these tests exist to catch
 * the answer never arrives at all, so an unbounded wait would hang the suite
 * instead of failing it, and a hang says far less than an assertion does.
 */
const FRAME_WAIT_MS = 2000

function configFor (overrides = {}) {
  return {
    agentId: AGENT,
    username: USERNAME,
    controlHost: '127.0.0.1',
    // Port 0 asks the kernel for a free one, so the suite never collides with
    // whatever else is listening on a developer's machine or a CI runner.
    controlPort: 0,
    idleTimeoutMs: 30_000,
    ...overrides
  }
}

function readingOf (overrides = {}) {
  return { state: 'ready', uptimeMs: 4210, stateMs: 1980, ...overrides }
}

/** Starts a control channel on an ephemeral loopback port and cleans it up after. */
async function startServer (t, { config = configFor(), reading = readingOf() } = {}) {
  const shutdowns = { count: 0 }
  const server = createControlServer({
    config,
    describe: () => reading,
    onShutdown: () => { shutdowns.count += 1 }
  })
  const address = await server.listen()
  t.after(() => server.close())
  return { server, port: address.port, shutdowns }
}

/** A request envelope, with everything the protocol requires. */
function request (op, requestId, overrides = {}) {
  return { op, protocol: PROTOCOL_VERSION, requestId, agentId: AGENT, ...overrides }
}

/** One controller's side of the channel: writes lines, reads decoded frames. */
class Controller {
  constructor (socket) {
    this.socket = socket
    this.frames = []
    this.waiters = []
    this.buffer = ''
    this.closed = false
    socket.setEncoding('utf8')
    socket.on('data', (text) => {
      this.buffer += text
      let at = this.buffer.indexOf('\n')
      while (at !== -1) {
        this.deliver(this.buffer.slice(0, at))
        this.buffer = this.buffer.slice(at + 1)
        at = this.buffer.indexOf('\n')
      }
    })
    socket.on('close', () => {
      this.closed = true
      while (this.waiters.length > 0) this.waiters.shift()(null)
    })
    socket.on('error', () => {})
  }

  static connect (port, t) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        const controller = new Controller(socket)
        if (t !== undefined) t.after(() => socket.destroy())
        resolve(controller)
      })
      socket.once('error', reject)
    })
  }

  deliver (line) {
    const frame = JSON.parse(line)
    if (this.waiters.length > 0) this.waiters.shift()(frame)
    else this.frames.push(frame)
  }

  /** Sends a request as one line. */
  send (frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`)
  }

  /** Sends bytes verbatim, for the frames a legal encoder would never produce. */
  sendRaw (text) {
    this.socket.write(text)
  }

  /** The next frame, or null if the channel closed first. */
  next () {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift())
    if (this.closed) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('no frame arrived within the bounded wait')),
        FRAME_WAIT_MS
      )
      this.waiters.push((frame) => {
        clearTimeout(timer)
        resolve(frame)
      })
    })
  }

  /** The next `count` frames, in the order they arrive. */
  async nextFrames (count) {
    const frames = []
    for (let i = 0; i < count; i += 1) frames.push(await this.next())
    return frames
  }

  /** Waits for the channel to close. */
  untilClosed () {
    if (this.closed) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('channel did not close')), FRAME_WAIT_MS)
      this.socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

/** Connects and completes the handshake, which every other operation requires. */
async function handshaken (t, port, id = 'req-hello') {
  const controller = await Controller.connect(port, t)
  controller.send(request('handshake', id))
  const accepted = await controller.next()
  assert.equal(accepted.op, 'handshake')
  return controller
}

test('a handshake is required before any other operation', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  controller.send(request('status', 'req-1'))
  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    requestId: 'req-1',
    agentId: AGENT,
    error: 'handshakeRequired'
  })

  controller.send(request('handshake', 'req-2'))
  assert.deepEqual(await controller.next(), {
    op: 'handshake',
    protocol: PROTOCOL_VERSION,
    requestId: 'req-2',
    agentId: AGENT,
    state: 'ready',
    username: USERNAME
  })

  controller.send(request('status', 'req-3'))
  const report = await controller.next()
  assert.equal(report.op, 'status')
  assert.equal(report.state, 'ready')
})

test('a handshake is idempotent and answered the same way twice', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  controller.send(request('handshake', 'req-1'))
  const first = await controller.next()
  controller.send(request('handshake', 'req-2'))
  const second = await controller.next()

  assert.deepEqual({ ...first, requestId: 'same' }, { ...second, requestId: 'same' })
})

test('a status report is the correlated ping, and counts answers before itself', async (t) => {
  const { port } = await startServer(t, { reading: readingOf({ state: 'dead', stateMs: 250 }) })
  const controller = await handshaken(t, port, 'req-hello')

  controller.send(request('status', 'req-1'))
  assert.deepEqual(await controller.next(), {
    op: 'status',
    protocol: PROTOCOL_VERSION,
    requestId: 'req-1',
    agentId: AGENT,
    state: 'dead',
    uptimeMs: 4210,
    stateMs: 250,
    // The handshake is the one answer already written.
    requestsHandled: 1
  })
})

test('one request id is answered once, and repeating it is refused', async (t) => {
  const { port } = await startServer(t)
  const controller = await handshaken(t, port)

  controller.send(request('status', 'req-1'))
  assert.equal((await controller.next()).op, 'status')

  controller.send(request('status', 'req-1'))
  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    requestId: 'req-1',
    agentId: AGENT,
    error: 'duplicateRequestId'
  })
})

test('the duplicate window is bounded, and forgetting the oldest id is the cost', async (t) => {
  const { port } = await startServer(t)
  const controller = await handshaken(t, port, 'req-oldest')

  // Fill the window past its bound with distinct ids, which evicts 'req-oldest'.
  for (let i = 0; i < MAX_TRACKED_REQUEST_IDS; i += 1) {
    controller.send(request('status', `req-fill-${i}`))
    // One at a time, so the outstanding bound is never the thing under test here.
    assert.equal((await controller.next()).op, 'status')
  }

  controller.send(request('status', 'req-oldest'))
  const answer = await controller.next()
  assert.equal(answer.op, 'status', 'an evicted id gets a fresh answer, not a refusal')
})

test('a request naming another agent is refused', async (t) => {
  const { port } = await startServer(t)
  const controller = await handshaken(t, port)

  controller.send(request('status', 'req-1', { agentId: 'agent-beta' }))
  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    requestId: 'req-1',
    agentId: AGENT,
    error: 'wrongAgent'
  })
})

test('a shutdown is accepted, repeatable, and stops accepting other work', async (t) => {
  const { port, shutdowns, server } = await startServer(t)
  const controller = await handshaken(t, port)

  controller.send(request('shutdown', 'req-1'))
  assert.deepEqual(await controller.next(), {
    op: 'shutdown',
    protocol: PROTOCOL_VERSION,
    requestId: 'req-1',
    agentId: AGENT,
    state: 'stopping'
  })
  assert.equal(server.shuttingDown, true)

  controller.send(request('shutdown', 'req-2'))
  const again = await controller.next()
  assert.equal(again.op, 'shutdown')
  assert.equal(again.state, 'stopping')
  assert.equal(shutdowns.count, 1, 'the body is told to stop exactly once')

  controller.send(request('status', 'req-3'))
  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    requestId: 'req-3',
    agentId: AGENT,
    error: 'shuttingDown'
  })
})

test('a connection opened while shutting down is turned away', async (t) => {
  const { port } = await startServer(t)
  const first = await handshaken(t, port)
  first.send(request('shutdown', 'req-1'))
  assert.equal((await first.next()).op, 'shutdown')

  const late = await Controller.connect(port, t)
  assert.deepEqual(await late.next(), {
    protocol: PROTOCOL_VERSION,
    agentId: AGENT,
    error: 'shuttingDown'
  })
  await late.untilClosed()
})

test('more queued requests than the outstanding bound are refused, and the rest answered', async (t) => {
  const { port } = await startServer(t)
  const controller = await handshaken(t, port)

  const overshoot = 4
  const total = MAX_OUTSTANDING_REQUESTS + overshoot
  // One write, so every line arrives before any of them can be handled. This is
  // the flood the bound exists for: a single packet inside the frame cap.
  let burst = ''
  for (let i = 0; i < total; i += 1) {
    burst += `${JSON.stringify(request('status', `req-${i}`))}\n`
  }
  controller.sendRaw(burst)

  const frames = await controller.nextFrames(total)
  const answered = frames.filter((frame) => frame.op === 'status')
  const refused = frames.filter((frame) => frame.error === 'tooManyRequests')
  assert.equal(answered.length, MAX_OUTSTANDING_REQUESTS)
  assert.equal(refused.length, overshoot)
  // Every request is answered exactly once, whichever side of the bound it fell on.
  assert.equal(new Set(frames.map((frame) => frame.requestId)).size, total)
})

test('more connections than the bound allows are turned away', async (t) => {
  const { port, server } = await startServer(t)
  const held = []
  for (let i = 0; i < MAX_CONTROL_CONNECTIONS; i += 1) {
    held.push(await handshaken(t, port, `req-hello-${i}`))
  }
  assert.equal(server.connectionCount, MAX_CONTROL_CONNECTIONS)

  const extra = await Controller.connect(port, t)
  assert.deepEqual(await extra.next(), {
    protocol: PROTOCOL_VERSION,
    agentId: AGENT,
    error: 'tooManyRequests'
  })
  await extra.untilClosed()
  // The connections already being served are untouched by the refusal.
  held[0].send(request('status', 'req-after'))
  assert.equal((await held[0].next()).op, 'status')
})

test('a silent connection is told it timed out and then closed', async (t) => {
  const { port } = await startServer(t, { config: configFor({ idleTimeoutMs: 1000 }) })
  const controller = await Controller.connect(port, t)

  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    agentId: AGENT,
    error: 'timeout'
  })
  await controller.untilClosed()
})

test('a line past the frame cap is refused, and the channel keeps working', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  controller.sendRaw(`${'x'.repeat(MAX_FRAME_BYTES + 1000)}\n`)
  assert.deepEqual(await controller.next(), {
    protocol: PROTOCOL_VERSION,
    agentId: AGENT,
    error: 'frameTooLarge'
  })

  // The oversized line was discarded up to its newline, so what follows is read
  // as a frame of its own rather than as more of the line that was refused.
  controller.send(request('handshake', 'req-1'))
  assert.equal((await controller.next()).op, 'handshake')
})

test('an oversized line is refused once rather than once per packet', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  const huge = 'x'.repeat(MAX_FRAME_BYTES * 3)
  for (let at = 0; at < huge.length; at += MAX_FRAME_BYTES) {
    controller.sendRaw(huge.slice(at, at + MAX_FRAME_BYTES))
  }
  controller.sendRaw('\n')

  assert.equal((await controller.next()).error, 'frameTooLarge')
  controller.send(request('handshake', 'req-1'))
  assert.equal((await controller.next()).op, 'handshake')
})

test('every malformed frame is refused with the fact that names it', async (t) => {
  const { port } = await startServer(t)
  const cases = [
    { what: 'not JSON at all', raw: 'nonsense\n', error: 'malformedFrame' },
    { what: 'an empty line', raw: '\n', error: 'malformedFrame' },
    { what: 'a JSON array', raw: '[1,2]\n', error: 'malformedFrame' },
    {
      what: 'a later protocol generation',
      raw: `${JSON.stringify(request('status', 'req-p', { protocol: 2 }))}\n`,
      error: 'unsupportedProtocol'
    },
    {
      what: 'an operation this generation does not have',
      raw: `${JSON.stringify(request('perceive', 'req-o'))}\n`,
      error: 'unknownOperation'
    },
    {
      what: 'a blank request id',
      raw: `${JSON.stringify(request('status', ''))}\n`,
      error: 'invalidField'
    },
    {
      what: 'a blank agent id',
      raw: `${JSON.stringify(request('status', 'req-a', { agentId: '' }))}\n`,
      error: 'invalidField'
    },
    {
      what: 'an over-long request id',
      raw: `${JSON.stringify(request('status', `req-${'x'.repeat(61)}`))}\n`,
      error: 'invalidField'
    },
    {
      what: 'a field the contract forbids',
      raw: `${JSON.stringify(request('handshake', 'req-x', { nonce: 7 }))}\n`,
      error: 'invalidField'
    }
  ]

  for (const { what, raw, error } of cases) {
    // A fresh connection each time, so no case can be answered as a duplicate of
    // another's id and the handshake gate is the same for all of them.
    const controller = await Controller.connect(port, t)
    controller.sendRaw(raw)
    const frame = await controller.next()
    assert.equal(frame.error, error, what)
    assert.equal(frame.agentId, AGENT, `${what} still names the agent`)
    controller.socket.destroy()
  }
})

test('a refusal echoes a readable request id and never invents one', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  // Readable id, refusable frame: the refusal can be correlated.
  controller.sendRaw(`${JSON.stringify(request('status', 'req-1', { protocol: 9 }))}\n`)
  assert.equal((await controller.next()).requestId, 'req-1')

  // No readable id: the refusal carries none rather than a placeholder.
  controller.sendRaw('nonsense\n')
  const frame = await controller.next()
  assert.equal(Object.hasOwn(frame, 'requestId'), false)
})

test('a flood of malformed frames inside the cap is bounded like any other work', async (t) => {
  const { port } = await startServer(t)
  const controller = await Controller.connect(port, t)

  const lines = 40
  controller.sendRaw('nonsense\n'.repeat(lines))
  const frames = await controller.nextFrames(lines)

  const malformed = frames.filter((frame) => frame.error === 'malformedFrame')
  const overBudget = frames.filter((frame) => frame.error === 'tooManyRequests')
  assert.equal(malformed.length + overBudget.length, lines, 'each line gets exactly one answer')
  assert.ok(overBudget.length > 0, 'the outstanding bound applies to junk as well as to requests')
})

test('the channel refuses to bind to anything but a loopback literal', async (t) => {
  for (const controlHost of ['0.0.0.0', '::', '192.168.1.10', 'localhost', 'example.com']) {
    const server = createControlServer({
      config: configFor({ controlHost }),
      describe: () => readingOf(),
      onShutdown: () => {}
    })
    await assert.rejects(
      () => server.listen(),
      /loopback/,
      `${controlHost} must be refused`
    )
    assert.equal(server.address(), null, `${controlHost} must not be bound`)
  }
})

test('the channel binds to a loopback literal and reports where', async (t) => {
  const { server, port } = await startServer(t)
  assert.equal(server.address().address, '127.0.0.1')
  assert.ok(port > 0)
})

test('closing the channel drops every connection and can be repeated', async (t) => {
  const { server, port } = await startServer(t)
  const controller = await handshaken(t, port)
  assert.equal(server.connectionCount, 1)

  await server.close()
  await controller.untilClosed()
  assert.equal(server.connectionCount, 0)
  await server.close()
})
