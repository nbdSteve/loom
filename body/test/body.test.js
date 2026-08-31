'use strict'

/**
 * The body process, driven the way a controller drives it: over a real loopback
 * socket, against a fake Mineflayer client that emits exactly the events the real
 * one emits.
 *
 * The client is fake and the socket is not, because the two halves fail in different
 * ways. A lifecycle is Mineflayer's event order and can be stated at a desk; framing,
 * flood behaviour and a deterministic close are socket behaviour, and a mock that is
 * not a socket cannot express them.
 */

const assert = require('node:assert/strict')
const net = require('node:net')
const { EventEmitter } = require('node:events')
const { once } = require('node:events')
const { test } = require('node:test')

const {
  MAX_CONTROL_CONNECTIONS,
  MAX_REFUSALS_PER_CONNECTION,
  createBody
} = require('../src/body')
const { MAX_FRAME_BYTES } = require('../src/protocol')

const AGENT = 'loom.test.body'
const USERNAME = 'loom_test'

/**
 * A Mineflayer client, as far as this process is concerned.
 *
 * `end` is present from the start and `quit` appears only at `login`, because that is
 * what Mineflayer does: `end` is defined on the bot at construction
 * (`mineflayer/lib/loader.js`) while `quit` is injected by a plugin during login
 * (`mineflayer/lib/plugins/kick.js`). A fake that offered `quit` throughout hid the
 * fact that a body stopped before login had nothing to call.
 */
function fakeBot () {
  const bot = new EventEmitter()
  bot.subscribed = []
  bot.ends = 0
  const on = bot.on.bind(bot)
  bot.on = (event, listener) => {
    bot.subscribed.push(event)
    return on(event, listener)
  }
  bot.end = () => { bot.ends += 1 }
  // Subscribed with the raw `on`, so this fake's own bookkeeping is not mistaken for
  // a subscription the body under test made.
  on('login', () => { bot.quit = (reason) => bot.end(reason) })
  return bot
}

/** A port nothing is listening on, so a test never has to guess one. */
async function freePort () {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen({ host: '127.0.0.1', port: 0 }, resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/**
 * Starts a body with a fake client on a free control port.
 *
 * `created` is the options the body handed to `createBot`, which is where the
 * Mineflayer decisions this process makes are observable.
 */
async function startedBody (overrides = {}) {
  const bot = fakeBot()
  let created
  const states = []
  const body = createBody({
    agentId: AGENT,
    username: USERNAME,
    minecraft: { host: '127.0.0.1', port: 25565 },
    control: { host: '127.0.0.1', port: await freePort() },
    createBot: (options) => {
      created = options
      return bot
    },
    onState: (state) => states.push(state),
    ...overrides
  })
  const { control } = await body.start()
  return { body, bot, created, states, port: control.port }
}

/** A controller: sends whole frames, and reads whole frames back. */
function controller (port) {
  const socket = net.connect({ host: '127.0.0.1', port })
  socket.setEncoding('utf8')
  // A controller that keeps writing at a channel the body has closed earns a reset,
  // which is the ordinary end of a flood rather than a failure of the test.
  socket.on('error', () => {})
  const taken = []
  const waiting = []
  let pending = ''
  socket.on('data', (chunk) => {
    pending += chunk
    let end = pending.indexOf('\n')
    while (end !== -1) {
      const line = pending.slice(0, end)
      pending = pending.slice(end + 1)
      if (waiting.length > 0) waiting.shift()(line)
      else taken.push(line)
      end = pending.indexOf('\n')
    }
  })
  return {
    socket,
    connected: once(socket, 'connect'),
    // Resolved rather than `once(socket, 'close')`, which attaches an `error`
    // listener of its own and *rejects* on it - and a connection the body closed
    // under a bound is exactly the one whose last act is a reset. Waiting for a close
    // must not depend on how quietly it arrived.
    closed: new Promise((resolve) => socket.once('close', resolve)),
    send (frame) {
      socket.write(typeof frame === 'string' ? frame + '\n' : JSON.stringify(frame) + '\n')
    },
    next () {
      return new Promise((resolve) => {
        if (taken.length > 0) resolve(taken.shift())
        else waiting.push(resolve)
      })
    },
    async answer (frame) {
      this.send(frame)
      return JSON.parse(await this.next())
    },
    stop () {
      socket.destroy()
    }
  }
}

/** A request of this generation, correlated and addressed to the body under test. */
function request (op, requestId, overrides = {}) {
  return { op, protocol: 1, requestId, agentId: AGENT, ...overrides }
}

/** A connected controller that has agreed the protocol generation. */
async function handshaken (port) {
  const peer = controller(port)
  await peer.connected
  const accepted = await peer.answer(request('handshake', 'h1'))
  assert.equal(accepted.op, 'handshake')
  return peer
}

test('a body connects offline, with respawn explicitly off', async () => {
  const { body, created } = await startedBody()
  try {
    // Mineflayer defaults `respawn` to true, which would make coming back to life a
    // decision this process took by omission.
    assert.equal(created.respawn, false)
    assert.equal(created.auth, 'offline')
    assert.equal(created.host, '127.0.0.1')
    assert.equal(created.port, 25565)
    assert.equal(created.username, USERNAME)
    assert.equal(created.hideErrors, true)
    // Nothing that could carry a credential is configured, and the version is left
    // to Mineflayer unless it was asked for.
    assert.equal('password' in created, false)
    assert.equal('version' in created, false)
    assert.deepEqual(Object.keys(created).sort(), [
      'auth', 'hideErrors', 'host', 'port', 'respawn', 'username'
    ])
  } finally {
    await body.stop()
  }
})

test('an explicitly configured version is carried', async () => {
  const { body, created } = await startedBody({
    minecraft: { host: '127.0.0.1', port: 25565, version: '1.21.1' }
  })
  try {
    assert.equal(created.version, '1.21.1')
  } finally {
    await body.stop()
  }
})

test('a body subscribes to the lifecycle and to nothing else', async () => {
  const { body, bot } = await startedBody()
  try {
    // The whole subscription is the lifecycle: no tick, no physics, no chat, no
    // gameplay event of any kind, so this process cannot act on the world.
    assert.deepEqual([...bot.subscribed].sort(), ['death', 'end', 'error', 'login', 'spawn'])
  } finally {
    await body.stop()
  }
})

test('a lifecycle is followed one event at a time', async () => {
  const { body, bot, states } = await startedBody()
  try {
    assert.equal(body.state(), 'connecting')
    bot.emit('login')
    assert.equal(body.state(), 'loggedIn')
    bot.emit('spawn')
    assert.equal(body.state(), 'ready')
    bot.emit('death')
    assert.equal(body.state(), 'dead')
    bot.emit('end')
    assert.equal(body.state(), 'disconnected')
    assert.deepEqual(states, ['loggedIn', 'ready', 'dead', 'disconnected'])
  } finally {
    await body.stop()
  }
})

test('a dead reconnect reaches dead without ever reaching spawn', async () => {
  const { body, bot } = await startedBody()
  try {
    // A body that logs in already dead gets `login` then `death` and no `spawn` at
    // all, so a process waiting on `spawn` would report `connecting` throughout.
    bot.emit('login')
    bot.emit('death')
    assert.equal(body.state(), 'dead')
  } finally {
    await body.stop()
  }
})

test('a client error is a failed body, not a stopped one', async () => {
  const { body, bot } = await startedBody()
  try {
    bot.emit('error', new Error('refused'))
    assert.equal(body.state(), 'failed')
  } finally {
    await body.stop()
  }
})

test('a server disconnect is reported and does not reconnect', async () => {
  const { body, bot } = await startedBody()
  try {
    bot.emit('login')
    bot.emit('end')
    assert.equal(body.state(), 'disconnected')
    // Whether to come back is the controller's call: nothing here asked for a
    // second client.
    assert.equal(bot.ends, 0)
  } finally {
    await body.stop()
  }
})

test('a status report answers the correlated request that asked for it', async () => {
  const { body, bot, port } = await startedBody()
  const peer = await handshaken(port)
  try {
    bot.emit('login')
    const report = await peer.answer(request('status', 's1'))
    assert.equal(report.op, 'status')
    assert.equal(report.requestId, 's1')
    assert.equal(report.agentId, AGENT)
    assert.equal(report.state, 'loggedIn')
    // The handshake and this status are the two requests handled, and a state is
    // never older than the process.
    assert.equal(report.requestsHandled, 2)
    assert.ok(report.stateMs <= report.uptimeMs)
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('a status snapshot samples its clock once', async () => {
  let current = 1_000
  let samples = 0
  const { body, port } = await startedBody({
    now: () => {
      samples += 1
      return current
    }
  })
  const peer = await handshaken(port)
  try {
    assert.equal(samples, 1)
    current = 1_250
    const report = await peer.answer(request('status', 's1'))
    assert.equal(samples, 2)
    assert.equal(report.uptimeMs, 250)
    assert.equal(report.stateMs, 250)
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('a backward wall-clock correction cannot reduce status durations', async () => {
  const wallClock = Date.now
  const { body, port } = await startedBody()
  const peer = await handshaken(port)
  try {
    await new Promise((resolve) => setTimeout(resolve, 10))
    const before = await peer.answer(request('status', 's1'))
    assert.ok(before.uptimeMs > 0)
    Date.now = () => 0
    const after = await peer.answer(request('status', 's2'))
    assert.ok(after.uptimeMs >= before.uptimeMs)
    assert.ok(after.stateMs >= before.stateMs)
  } finally {
    Date.now = wallClock
    peer.stop()
    await body.stop()
  }
})

test('a handshake reports the body it is a handshake with', async () => {
  const { body, port } = await startedBody()
  const peer = controller(port)
  await peer.connected
  try {
    const accepted = await peer.answer(request('handshake', 'h1'))
    assert.equal(accepted.op, 'handshake')
    assert.equal(accepted.protocol, 1)
    assert.equal(accepted.requestId, 'h1')
    assert.equal(accepted.agentId, AGENT)
    assert.equal(accepted.username, USERNAME)
    assert.equal(accepted.state, 'connecting')
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('every refusal the control channel can reach carries its own code', async () => {
  const { body, port } = await startedBody()
  try {
    const before = controller(port)
    await before.connected
    // Nothing but a handshake is answered before one.
    assert.equal((await before.answer(request('status', 'r1'))).error, 'handshakeRequired')
    before.stop()

    const peer = await handshaken(port)
    const cases = [
      ['not json at all', 'malformedFrame'],
      [request('status', 'r2', { protocol: 2 }), 'unsupportedProtocol'],
      [request('jump', 'r3'), 'unknownOperation'],
      [request('status', 'r4', { agentId: 'someone.else' }), 'wrongAgent'],
      [request('status', ''), 'invalidField'],
      [request('status', 'r5', { extra: 1 }), 'invalidField'],
      [request('handshake', 'h1'), 'duplicateRequestId']
    ]
    for (const [frame, code] of cases) {
      const refused = await peer.answer(frame)
      assert.equal(refused.error, code, `expected ${code}`)
      assert.equal(refused.agentId, AGENT)
      assert.equal('op' in refused, false)
    }
    peer.stop()
  } finally {
    await body.stop()
  }
})

test('an unreadable frame is refused without an id it could not read', async () => {
  const { body, port } = await startedBody()
  const peer = controller(port)
  await peer.connected
  try {
    const refused = await peer.answer('{')
    assert.equal(refused.error, 'malformedFrame')
    // There is no request to correlate a refusal with, so none is claimed.
    assert.equal('requestId' in refused, false)
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('a frame with no end is refused and its connection closed', async () => {
  const { body, port } = await startedBody()
  const peer = controller(port)
  await peer.connected
  try {
    // No newline anywhere: the bound a per-frame check cannot see.
    peer.socket.write('x'.repeat(MAX_FRAME_BYTES + 1))
    const refused = JSON.parse(await peer.next())
    assert.equal(refused.error, 'frameTooLarge')
    await peer.closed
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('a flood of malformed frames is bounded and does not end the body', async () => {
  const { body, port } = await startedBody()
  const flood = controller(port)
  await flood.connected
  try {
    for (let sent = 0; sent < MAX_REFUSALS_PER_CONNECTION * 4; sent += 1) flood.send('nonsense')
    for (let read = 0; read < MAX_REFUSALS_PER_CONNECTION; read += 1) {
      assert.equal(JSON.parse(await flood.next()).error, 'malformedFrame')
    }
    // The connection goes, the process stays: one bad channel is not a reason to
    // abandon a live player.
    await flood.closed
    assert.equal(body.state(), 'connecting')

    const peer = await handshaken(port)
    peer.stop()
  } finally {
    flood.stop()
    await body.stop()
  }
})

test('a silent connection is closed with the protocol word for it', async () => {
  const { body, port } = await startedBody({ idleMs: 20 })
  const peer = controller(port)
  await peer.connected
  try {
    const refused = JSON.parse(await peer.next())
    assert.equal(refused.error, 'timeout')
    await peer.closed
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('control connection admission is bounded without ending the body', async () => {
  const { body, port } = await startedBody()
  const admitted = []
  let overflow
  let replacement
  try {
    for (let count = 0; count < MAX_CONTROL_CONNECTIONS; count += 1) {
      admitted.push(await handshaken(port))
    }

    overflow = controller(port)
    await overflow.connected
    const refused = JSON.parse(await overflow.next())
    assert.equal(refused.error, 'tooManyRequests')
    assert.equal('requestId' in refused, false)
    await overflow.closed
    assert.equal(body.state(), 'connecting')

    const released = admitted.shift()
    released.stop()
    await released.closed
    await new Promise((resolve) => setImmediate(resolve))
    replacement = await handshaken(port)
  } finally {
    overflow?.stop()
    replacement?.stop()
    for (const peer of admitted) peer.stop()
    await body.stop()
  }
})

test('a correlated shutdown is answered before anything closes', async () => {
  const { body, bot, port, states } = await startedBody()
  const peer = await handshaken(port)
  try {
    const accepted = await peer.answer(request('shutdown', 'x1'))
    assert.equal(accepted.op, 'shutdown')
    assert.equal(accepted.requestId, 'x1')
    assert.equal(accepted.state, 'stopping')
    await peer.closed
    await body.stop()
    assert.equal(body.state(), 'stopping')
    assert.equal(bot.ends, 1)
    assert.deepEqual(states, ['stopping'])
    // The control channel is gone with the process, not merely quiet.
    const after = net.connect({ host: '127.0.0.1', port })
    const [failure] = await once(after, 'error')
    assert.equal(failure.code, 'ECONNREFUSED')
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('a request pipelined behind a shutdown is refused rather than served', async () => {
  const { body, port } = await startedBody()
  const peer = await handshaken(port)
  try {
    // Both frames in one write, which is how a controller that does not wait sends
    // them: the shutdown is accepted and the request behind it is told why it was
    // not, on the socket it is still holding.
    peer.socket.write(
      JSON.stringify(request('shutdown', 'x1')) + '\n' +
      JSON.stringify(request('status', 's1')) + '\n'
    )
    assert.equal(JSON.parse(await peer.next()).op, 'shutdown')
    assert.equal(JSON.parse(await peer.next()).error, 'shuttingDown')
    await peer.closed
    await body.stop()
    assert.equal(body.state(), 'stopping')
  } finally {
    peer.stop()
    await body.stop()
  }
})

test('stopping is idempotent and terminal', async () => {
  const { body, bot, states } = await startedBody()
  const first = body.stop()
  // The same promise, so a second caller cannot close anything a second time.
  assert.equal(body.stop(), first)
  await first
  await body.stop()
  assert.equal(bot.ends, 1)
  // A client's own `end` arrives *because* of the shutdown, and must not overwrite
  // the terminal state with a body that merely dropped.
  bot.emit('end')
  assert.equal(body.state(), 'stopping')
  assert.deepEqual(states, ['stopping'])
})

test('a listener that stops the body from its own terminal state stops it once', async () => {
  // What the entry point does: `stopping` is the state it exits on, so it answers the
  // transition by stopping. Announced before the promise existed, that re-entrant call
  // built a second teardown and ended the client twice.
  const bot = fakeBot()
  // Closed over rather than passed in: nothing transitions while `createBody` runs, so
  // the listener cannot be reached before the binding it names exists.
  const body = createBody({
    agentId: AGENT,
    username: USERNAME,
    minecraft: { host: '127.0.0.1', port: 25565 },
    control: { host: '127.0.0.1', port: await freePort() },
    createBot: () => bot,
    onState: (state) => { if (state === 'stopping') body.stop() }
  })
  const { control } = await body.start()
  const first = body.stop()
  assert.equal(body.stop(), first)
  await first
  assert.equal(bot.ends, 1)
  assert.equal(body.state(), 'stopping')
  // And the channel really closed, rather than being closed twice and reopened.
  const after = net.connect({ host: '127.0.0.1', port: control.port })
  const [failure] = await once(after, 'error')
  assert.equal(failure.code, 'ECONNREFUSED')
})

test('a body stopped before it ever logged in still ends its connection', async () => {
  const { body, bot } = await startedBody()
  // The state a body spends its whole life in when the server is not there, and the
  // one where Mineflayer has not injected `quit` yet.
  assert.equal(body.state(), 'connecting')
  assert.equal(bot.quit, undefined)
  await body.stop()
  assert.equal(bot.ends, 1)
})

test('a client that will not end does not stop the process from stopping', async () => {
  const { body, bot } = await startedBody()
  bot.end = () => { throw new Error('already ended') }
  await body.stop()
  assert.equal(body.state(), 'stopping')
})

test('a body that failed still stops deterministically', async () => {
  const { body, bot } = await startedBody()
  bot.emit('error', new Error('refused'))
  await body.stop()
  assert.equal(body.state(), 'stopping')
  assert.equal(bot.ends, 1)
})

test('only a loopback literal is accepted, to bind or to connect', () => {
  const ok = { agentId: AGENT, username: USERNAME, createBot: fakeBot }
  const wherever = (host) => createBody({
    ...ok,
    minecraft: { host, port: 25565 },
    control: { host: '127.0.0.1', port: 25575 }
  })
  for (const host of ['127.0.0.1', '127.1.2.3', '::1']) {
    assert.doesNotThrow(() => wherever(host))
  }
  for (const host of [
    'localhost',
    '0.0.0.0',
    '10.0.0.1',
    '::',
    '127.0.0.256',
    '127.099.099.099',
    '127.0.0.01',
    ''
  ]) {
    // A name is refused rather than resolved: what it means is whatever the host's
    // resolver last said.
    assert.throws(() => wherever(host), /minecraftHost$/)
  }
  for (const host of ['localhost', '127.099.099.099']) {
    assert.throws(() => createBody({
      ...ok,
      minecraft: { host: '127.0.0.1', port: 25565 },
      control: { host, port: 25575 }
    }), /controlHost$/)
  }
})

test('a configuration is refused by field name and never by value', () => {
  const ok = {
    minecraft: { host: '127.0.0.1', port: 25565 },
    control: { host: '127.0.0.1', port: 25575 },
    createBot: fakeBot
  }
  const cases = [
    [{ ...ok, agentId: '', username: USERNAME }, 'agentId'],
    [{ ...ok, agentId: 'has space', username: USERNAME }, 'agentId'],
    [{ ...ok, agentId: '/etc/passwd', username: USERNAME }, 'agentId'],
    [{ ...ok, agentId: AGENT, username: 'no' }, 'username'],
    [{ ...ok, agentId: AGENT, username: 'far.too.long.for.a.name' }, 'username'],
    [{ ...ok, agentId: AGENT, username: USERNAME, minecraft: { host: '127.0.0.1', port: 0 } }, 'minecraftPort'],
    [{ ...ok, agentId: AGENT, username: USERNAME, control: { host: '127.0.0.1', port: Number.NaN } }, 'controlPort'],
    [{ ...ok, agentId: AGENT, username: USERNAME, control: { host: '127.0.0.1', port: 70000 } }, 'controlPort']
  ]
  for (const [configuration, field] of cases) {
    assert.throws(() => createBody(configuration), (thrown) => {
      assert.equal(thrown.message, `the loom body refuses this configuration: ${field}`)
      return true
    })
  }
})
