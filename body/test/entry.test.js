'use strict'

/**
 * The entry point, run as a process, because that is the only place two of its
 * properties exist: an exit status, and a signal.
 *
 * The Minecraft server here is a socket that accepts a connection and then says
 * nothing, which is enough to hold a real Mineflayer client in its handshake for the
 * length of a test. Nothing in this file needs a Paper server, and nothing in it
 * touches a credential - the body connects in offline mode to loopback, which is the
 * whole of its authentication.
 */

const assert = require('node:assert/strict')
const net = require('node:net')
const path = require('node:path')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { test } = require('node:test')

const ENTRY = path.join(__dirname, '..', 'bin', 'loom-body.js')

/** A port nothing is listening on. */
async function freePort () {
  const probe = net.createServer()
  await new Promise((resolve) => probe.listen({ host: '127.0.0.1', port: 0 }, resolve))
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return port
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
function run (env) {
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let said = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { said += chunk })
  return {
    child,
    said: () => said,
    ended: once(child, 'exit')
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
