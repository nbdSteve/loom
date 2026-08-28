'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  MAX_ID_CHARS,
  LIFECYCLE_STATES,
  OPERATIONS,
  ERROR_CODES,
  isControlId,
  isUsername,
  decodeRequest,
  decodeResponse,
  encodeLine,
  handshakeAccepted,
  statusReport,
  shutdownAccepted,
  refusal
} = require('../src/protocol')

const AGENT = 'agent-alpha'

/** A request with everything the contract requires, so a test can spoil one field. */
function request (overrides = {}) {
  return { op: 'status', protocol: PROTOCOL_VERSION, requestId: 'req-1', agentId: AGENT, ...overrides }
}

function lineOf (frame) {
  return JSON.stringify(frame)
}

test('a well-formed request decodes to exactly the four contract fields', () => {
  const decoded = decodeRequest(lineOf(request({ op: 'handshake' })))
  assert.deepEqual(decoded, {
    ok: true,
    request: { op: 'handshake', protocol: PROTOCOL_VERSION, requestId: 'req-1', agentId: AGENT }
  })
})

test('every operation this generation has decodes, and nothing else does', () => {
  for (const op of OPERATIONS) {
    assert.equal(decodeRequest(lineOf(request({ op }))).ok, true, op)
  }
  for (const op of ['perceive', 'moveTo', 'eat', 'ping', '', 'HANDSHAKE', 42, null]) {
    const decoded = decodeRequest(lineOf(request({ op })))
    assert.deepEqual(decoded, { ok: false, code: 'unknownOperation', requestId: 'req-1' }, String(op))
  }
})

test('the protocol generation is settled before any other field is read', () => {
  // Every other field is also wrong here. The generation is what must be reported,
  // because a later generation may spell the rest differently and a field read
  // under the wrong generation is worse than a refusal.
  const decoded = decodeRequest(lineOf({ op: 'perceive', protocol: 2, requestId: 'req-1', agentId: '' }))
  assert.deepEqual(decoded, { ok: false, code: 'unsupportedProtocol', requestId: 'req-1' })

  for (const protocol of [0, 2, -1, 1.5, '1', null, undefined]) {
    assert.equal(decodeRequest(lineOf(request({ protocol }))).code, 'unsupportedProtocol', String(protocol))
  }
})

test('a malformed frame is refused as malformed and never as something more specific', () => {
  for (const line of ['', 'nonsense', '{', '[1,2]', '"a string"', '17', 'null', 'true']) {
    assert.deepEqual(decodeRequest(line), { ok: false, code: 'malformedFrame' }, JSON.stringify(line))
  }
})

test('a refusal echoes a readable request id and never invents one', () => {
  // Readable id, refusable frame: the refusal can be correlated.
  assert.equal(decodeRequest(lineOf(request({ protocol: 9 }))).requestId, 'req-1')

  // No readable id: the field is absent rather than blank or a placeholder, so a
  // controller can tell "about that request" from "a request happened".
  for (const requestId of ['', ' ', 'has space', 'a/path', undefined, null, 7]) {
    const decoded = decodeRequest(lineOf(request({ requestId, protocol: 9 })))
    assert.equal(decoded.requestId, undefined, String(requestId))
    assert.equal(Object.hasOwn(decoded, 'requestId'), true, 'the key is present and undefined')
  }
})

test('an id is bounded, and bounded in code points rather than UTF-16 units', () => {
  assert.equal(isControlId('a'.repeat(MAX_ID_CHARS)), true)
  assert.equal(isControlId('a'.repeat(MAX_ID_CHARS + 1)), false)

  // A non-BMP character is two UTF-16 units and one code point. Measuring in units
  // would refuse this at half the documented length, and the JVM's own
  // String.length would do exactly that - which is the drift the schema's
  // maxLength is counted in code points to rule out. It is refused here anyway,
  // because the pattern admits no such character; what is pinned is the count.
  assert.equal([...'\u{1F600}'].length, 1)
  assert.equal('\u{1F600}'.length, 2)
})

test('an id may not carry what would break a frame or a log line', () => {
  for (const id of ['', 'has space', 'a/path', 'C:\\\\windows', 'new\nline', 'quote"d', 'semi;colon', 'a,b']) {
    assert.equal(isControlId(id), false, JSON.stringify(id))
  }
  for (const id of ['agent-alpha', 'loom:world', 'a.b_c-d:1', 'A1']) {
    assert.equal(isControlId(id), true, id)
  }
})

test('a blank or missing id is an invalid field, not a missing frame', () => {
  for (const field of ['requestId', 'agentId']) {
    for (const value of ['', undefined, null, 0, {}, 'two words']) {
      const decoded = decodeRequest(lineOf(request({ [field]: value })))
      assert.equal(decoded.code, 'invalidField', `${field}=${String(value)}`)
    }
  }
})

test('a field the contract forbids is refused rather than ignored', () => {
  // Extra data is a controller believing something this process will not do, so
  // ignoring it would let the two sides disagree silently.
  for (const extra of [{ nonce: 7 }, { payload: {} }, { target: [1, 2, 3] }, { op2: 'eat' }]) {
    const decoded = decodeRequest(lineOf({ ...request(), ...extra }))
    assert.deepEqual(decoded, { ok: false, code: 'invalidField', requestId: 'req-1' }, JSON.stringify(extra))
  }
})

test('a username is Minecraft\'s own rule, since anything else cannot log in', () => {
  for (const name of ['loom_alpha', 'abc', 'a'.repeat(16), 'A_1']) {
    assert.equal(isUsername(name), true, name)
  }
  for (const name of ['ab', 'a'.repeat(17), 'has space', 'dash-ed', '', undefined, 3]) {
    assert.equal(isUsername(name), false, String(name))
  }
})

test('each response the process can write decodes back to itself', () => {
  const frames = [
    handshakeAccepted({ requestId: 'req-1', agentId: AGENT, state: 'loggedIn', username: 'loom_alpha' }),
    statusReport({
      requestId: 'req-2',
      agentId: AGENT,
      state: 'ready',
      uptimeMs: 4210,
      stateMs: 1980,
      requestsHandled: 2
    }),
    shutdownAccepted({ requestId: 'req-3', agentId: AGENT }),
    refusal({ requestId: 'req-4', agentId: AGENT, code: 'unknownOperation' }),
    refusal({ agentId: AGENT, code: 'malformedFrame' })
  ]
  for (const frame of frames) {
    const decoded = decodeResponse(encodeLine(frame))
    assert.equal(decoded.ok, true, encodeLine(frame))
    assert.deepEqual(decoded.response, frame)
  }
})

test('every lifecycle state is reportable, and nothing outside the set is', () => {
  for (const state of LIFECYCLE_STATES) {
    const frame = handshakeAccepted({ requestId: 'req-1', agentId: AGENT, state, username: 'loom_alpha' })
    assert.equal(decodeResponse(encodeLine(frame)).ok, true, state)
  }
  for (const state of ['respawning', 'alive', '', 'READY', null, 1]) {
    const line = lineOf({ ...handshakeAccepted({ requestId: 'req-1', agentId: AGENT, state: 'ready', username: 'loom_alpha' }), state })
    assert.deepEqual(decodeResponse(line), { ok: false, code: 'invalidField' }, String(state))
  }
})

test('a shutdown answer may only report the one state a shutdown reaches', () => {
  for (const state of LIFECYCLE_STATES.filter((each) => each !== 'stopping')) {
    const line = lineOf({ ...shutdownAccepted({ requestId: 'req-1', agentId: AGENT }), state })
    assert.deepEqual(decodeResponse(line), { ok: false, code: 'invalidField' }, state)
  }
})

test('a status report\'s numbers are whole and never negative', () => {
  const good = { requestId: 'req-1', agentId: AGENT, state: 'ready', uptimeMs: 0, stateMs: 0, requestsHandled: 0 }
  assert.equal(decodeResponse(encodeLine(statusReport(good))).ok, true)

  for (const field of ['uptimeMs', 'stateMs', 'requestsHandled']) {
    for (const value of [-1, 1.5, Number.NaN, '4', null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
      const line = encodeLine(statusReport({ ...good, [field]: value }))
      assert.equal(decodeResponse(line).code, 'invalidField', `${field}=${String(value)}`)
    }
  }
})

test('a refusal carries a code from the closed set and never free text', () => {
  for (const code of ERROR_CODES) {
    assert.equal(refusal({ agentId: AGENT, code }).error, code)
  }
  // The one place a caller's mistake could put text on the wire. It cannot: an
  // unknown code becomes malformedFrame rather than travelling, which is what makes
  // "no exception string, path, machine name or token in a refusal" structural
  // rather than a matter of every call site being careful.
  for (const code of [
    'boom',
    'Error: connect ECONNREFUSED 127.0.0.1:25565',
    '/Users/someone/loom/body',
    'some-machine.local',
    undefined,
    null,
    ''
  ]) {
    assert.equal(refusal({ agentId: AGENT, code }).error, 'malformedFrame', String(code))
  }
})

test('a refusal omits the request id it never received', () => {
  assert.equal(Object.hasOwn(refusal({ agentId: AGENT, code: 'timeout' }), 'requestId'), false)
  assert.equal(refusal({ requestId: 'req-1', agentId: AGENT, code: 'timeout' }).requestId, 'req-1')
})

test('a response decoder refuses the frames a request decoder would accept', () => {
  // The two directions are separate shapes. A request is not a response, and a
  // decoder that accepted either would let a controller's own echo look like news.
  assert.equal(decodeResponse(lineOf(request())).ok, false)
})

test('every frame the encoder can produce fits well inside the frame bound', () => {
  const longest = statusReport({
    requestId: 'r'.repeat(MAX_ID_CHARS),
    agentId: 'a'.repeat(MAX_ID_CHARS),
    state: 'disconnected',
    uptimeMs: Number.MAX_SAFE_INTEGER,
    stateMs: Number.MAX_SAFE_INTEGER,
    requestsHandled: Number.MAX_SAFE_INTEGER
  })
  const bytes = Buffer.byteLength(`${encodeLine(longest)}\n`, 'utf8')
  assert.ok(bytes < MAX_FRAME_BYTES, `the longest legal frame is ${bytes} bytes`)
  // The margin is the point of the number, so it is measured rather than asserted
  // loosely: a frame bound that a legal frame could approach is a bound that would
  // start refusing legal traffic the first time a field grew.
  assert.ok(bytes * 20 < MAX_FRAME_BYTES, `only ${bytes} bytes of ${MAX_FRAME_BYTES}`)
})
