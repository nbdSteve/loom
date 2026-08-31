'use strict'

/**
 * The entry point, run as a process, because that is the only place two of its
 * properties exist: an exit status, and a signal.
 *
 * The Minecraft server here is a socket, in one of two shapes: one that accepts a
 * connection and says nothing, which holds a real Mineflayer client in its handshake
 * for the length of a test, and one that accepts and then ends it, which is how a
 * client is made to have already disconnected. Nothing in this file needs a Paper
 * server, and nothing in it touches a credential - the body connects in offline mode
 * to loopback, which is the whole of its authentication.
 */

const assert = require('node:assert/strict')
const net = require('node:net')
const path = require('node:path')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { test } = require('node:test')

const { CONTROL_IDLE_MS } = require('../src/body')

const ENTRY = path.join(__dirname, '..', 'bin', 'loom-body.js')
const FAULTS = path.join(__dirname, 'fixtures', 'faults.js')

const AGENT = 'loom.test.body'
const CLIENT_CALLBACK_MARKER = 'CLIENT_CALLBACK_MARKER'
const CLIENT_CALLBACK_PATH = '/private/loom/client-callback.js'

/**
 * How long a shutdown is allowed to take to become an exited process.
 *
 * Generous against the 11 ms a real run measured, and decisively inside
 * `CONTROL_IDLE_MS`, which is the handle a shutdown used to wait out.
 */
const PROMPT_EXIT_MS = 5_000

/** The sentinel a process that did not exit inside its budget is reported as. */
const NEVER_EXITED = 'did not exit'

/** A port nothing is listening on. */
async function freePort () {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen({ host: '127.0.0.1', port: 0 }, resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/**
 * A server that accepts a connection and then ends it, the way a server that kicks a
 * player does: a clean FIN and no error, which reaches a Mineflayer client as `end`
 * and so reaches the body as `disconnected` rather than `failed`.
 */
async function droppingServer () {
  const held = []
  const server = net.createServer((socket) => {
    held.push(socket)
    socket.on('error', () => {})
    socket.end()
  })
  await new Promise((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve))
  return {
    port: server.address().port,
    async close () {
      // Destroyed rather than left ended: a FIN only half-closes, so the connection
      // stays in the server's own list and `close` would never call back.
      for (const socket of held) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** A server that accepts a connection and answers nothing. */
async function silentServer () {
  const held = []
  const server = net.createServer((socket) => held.push(socket))
  await new Promise((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, resolve))
  return {
    port: server.address().port,
    async close () {
      for (const socket of held) socket.destroy()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** Runs the entry point, collecting everything it says. */
function run (env, nodeArguments = []) {
  const child = spawn(process.execPath, [...nodeArguments, ENTRY], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stdout = ''
  let said = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { said += chunk })
  return {
    child,
    said: () => said,
    output: () => stdout + said,
    ended: once(child, 'exit')
  }
}

/** Waits for a line matching `pattern` to be said, or gives up. */
async function saying (started, pattern, attempts = 250) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (pattern.test(started.said())) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

/** A controller on the body's control channel: whole frames out, whole frames back. */
async function controlling (port) {
  const socket = net.connect({ host: '127.0.0.1', port })
  socket.setEncoding('utf8')
  socket.on('error', () => {})
  await once(socket, 'connect')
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
    async answer (op, requestId) {
      socket.write(JSON.stringify({ op, protocol: 1, requestId, agentId: AGENT }) + '\n')
      return JSON.parse(await new Promise((resolve) => {
        if (taken.length > 0) resolve(taken.shift())
        else waiting.push(resolve)
      }))
    },
    stop: () => socket.destroy()
  }
}

/** Waits until something is listening on `port`, or gives up. */
async function listening (port, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const reached = await new Promise((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port })
      probe.on('connect', () => { probe.destroy(); resolve(true) })
      probe.on('error', () => resolve(false))
    })
    if (reached) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

test('a configuration it will not run is refused by field name, and nothing else', async () => {
  const started = run({
    LOOM_BODY_AGENT_ID: '',
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_CONTROL_PORT: String(await freePort())
  })
  const [status] = await started.ended
  assert.equal(status, 2)
  // The one thing it says is the field's name: no value, no path, no stack.
  assert.equal(started.said(), 'the loom body refuses this configuration: agentId\n')
})

test('an unexpected startup failure reports only a closed code', async () => {
  const started = run({
    LOOM_BODY_AGENT_ID: AGENT,
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_CONTROL_PORT: String(await freePort()),
    LOOM_BODY_TEST_FAULT: 'mineflayer-load'
  }, ['--require', FAULTS])
  const [status] = await started.ended
  assert.equal(status, 1)
  assert.equal(
    started.said(),
    `the loom body could not start its Minecraft client: unavailable\nloom body ${AGENT}: stopping\n`
  )
})

test('an unsupported Minecraft version takes the failed client-start route', async () => {
  const started = run({
    LOOM_BODY_AGENT_ID: AGENT,
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_MC_VERSION: 'unsupported-version',
    LOOM_BODY_CONTROL_PORT: String(await freePort())
  })
  const [status] = await started.ended
  assert.equal(status, 1)
  assert.equal(
    started.said(),
    `the loom body could not start its Minecraft client: unavailable\nloom body ${AGENT}: stopping\n`
  )
  assert.equal(started.said().includes('could not open its control channel'), false)
})

test('an unknown control startup code is replaced by the closed fallback', async () => {
  const started = run({
    LOOM_BODY_AGENT_ID: AGENT,
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_CONTROL_PORT: String(await freePort()),
    LOOM_BODY_TEST_FAULT: 'control-listen'
  }, ['--require', FAULTS])
  const [status] = await started.ended
  assert.equal(status, 2)
  assert.equal(
    started.said(),
    `the loom body could not open its control channel: unavailable\nloom body ${AGENT}: stopping\n`
  )
})

test('a control port already taken is refused without naming the address', async () => {
  const taken = net.createServer()
  await new Promise((resolve) => taken.listen({ host: '127.0.0.1', port: 0 }, resolve))
  try {
    const started = run({
      LOOM_BODY_AGENT_ID: 'loom.test.body',
      LOOM_BODY_USERNAME: 'loom_test',
      LOOM_BODY_CONTROL_PORT: String(taken.address().port)
    })
    const [status] = await started.ended
    assert.equal(status, 2)
    assert.match(started.said(), /could not open its control channel: EADDRINUSE/)
    assert.equal(started.said().includes(String(taken.address().port)), false)
  } finally {
    await new Promise((resolve) => taken.close(resolve))
  }
})

test('a post-bind control error takes the bounded terminal route', async () => {
  const server = await silentServer()
  const started = run({
    LOOM_BODY_AGENT_ID: AGENT,
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_MC_HOST: '127.0.0.1',
    LOOM_BODY_MC_PORT: String(server.port),
    LOOM_BODY_MC_VERSION: '1.21.1',
    LOOM_BODY_CONTROL_PORT: String(await freePort()),
    LOOM_BODY_TEST_FAULT: 'control-accept'
  }, ['--require', FAULTS])
  try {
    const [status] = await started.ended
    assert.equal(status, 1)
    assert.equal(
      started.said(),
      `loom body ${AGENT}: failed\nloom body ${AGENT}: stopping\n`
    )
  } finally {
    started.child.kill('SIGKILL')
    await server.close()
  }
})

for (const fault of ['client-callback', 'client-rejection']) {
  test(`a ${fault} failure cannot reach Node's default exception output`, async () => {
    const server = await silentServer()
    const started = run({
      LOOM_BODY_AGENT_ID: AGENT,
      LOOM_BODY_USERNAME: 'loom_test',
      LOOM_BODY_MC_HOST: '127.0.0.1',
      LOOM_BODY_MC_PORT: String(server.port),
      LOOM_BODY_MC_VERSION: '1.21.1',
      LOOM_BODY_CONTROL_PORT: String(await freePort()),
      LOOM_BODY_TEST_FAULT: fault
    }, ['--require', FAULTS])
    try {
      const [status] = await started.ended
      const output = started.output()
      assert.equal(status, 1)
      assert.equal(
        output.split('\n').filter((line) => line === 'the loom body failed: unavailable').length,
        1
      )
      assert.deepEqual(
        output.split('\n').filter((line) => line.startsWith(`loom body ${AGENT}:`)),
        [`loom body ${AGENT}: stopping`]
      )
      assert.equal(output.includes(CLIENT_CALLBACK_MARKER), false)
      assert.equal(output.includes(CLIENT_CALLBACK_PATH), false)
    } finally {
      started.child.kill('SIGKILL')
      await server.close()
    }
  })
}

test('a shutdown after the client has already ended exits promptly', async () => {
  // The path a real run found: the Minecraft connection drops first, and only then is
  // the body asked to shut down. Left to the event loop draining, that took the whole
  // of `CONTROL_IDLE_MS` - a mute process holding its username for 30 s on a control
  // channel already refusing connections.
  assert.ok(PROMPT_EXIT_MS < CONTROL_IDLE_MS, 'the budget must be inside the bound')
  const server = await droppingServer()
  const control = await freePort()
  const started = run({
    LOOM_BODY_AGENT_ID: AGENT,
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_MC_HOST: '127.0.0.1',
    LOOM_BODY_MC_PORT: String(server.port),
    // Stated rather than negotiated, because negotiating it takes a server-list ping
    // and this socket answers nothing.
    LOOM_BODY_MC_VERSION: '1.21.1',
    LOOM_BODY_CONTROL_PORT: String(control)
  })
  try {
    assert.ok(await listening(control), 'the control channel never opened')
    assert.ok(await saying(started, /: disconnected/), 'the client never ended')
    const peer = await controlling(control)
    assert.equal((await peer.answer('handshake', 'h1')).op, 'handshake')
    const accepted = await peer.answer('shutdown', 'x1')
    assert.equal(accepted.state, 'stopping')
    peer.stop()

    const status = await Promise.race([
      started.ended.then(([exited]) => exited),
      new Promise((resolve) => setTimeout(() => resolve(NEVER_EXITED), PROMPT_EXIT_MS))
    ])
    // Raced rather than merely timed, so a body that goes back to waiting out a handle
    // fails this in seconds instead of holding the suite for the whole of the bound.
    assert.equal(status, 0, `exited ${status} within ${PROMPT_EXIT_MS} ms`)
    assert.equal(started.said().match(/stopping/g).length, 1)
    assert.equal(await listening(control, 1), false)
  } finally {
    started.child.kill('SIGKILL')
    await server.close()
  }
})

test('a signal stops one body once and leaves nothing behind', async () => {
  const server = await silentServer()
  const control = await freePort()
  const started = run({
    LOOM_BODY_AGENT_ID: 'loom.test.body',
    LOOM_BODY_USERNAME: 'loom_test',
    LOOM_BODY_MC_HOST: '127.0.0.1',
    LOOM_BODY_MC_PORT: String(server.port),
    LOOM_BODY_CONTROL_PORT: String(control)
  })
  try {
    assert.ok(await listening(control), 'the control channel never opened')
    started.child.kill('SIGTERM')
    const [status] = await started.ended
    // A signal is the host asking this process to go away, not a failure.
    assert.equal(status, 0)
    assert.match(started.said(), /loom body loom\.test\.body: stopping/)
    // Exactly one terminal state, however many handles had to be closed.
    assert.equal(started.said().match(/stopping/g).length, 1)
    // And the channel is gone with the process.
    assert.equal(await listening(control, 1), false)
  } finally {
    started.child.kill('SIGKILL')
    await server.close()
  }
})
