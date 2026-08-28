'use strict'

/**
 * The body-control protocol: bounds, and the only place a frame is turned into
 * or out of JSON.
 *
 * `contract/body-control.schema.json` is the source of truth for the shapes; the
 * types here are hand-written against it and kept honest by
 * `test/conformance.test.js`, exactly as the perception/decision contract's two
 * runtimes are. This module is pure - no socket, no clock, no Mineflayer - so
 * every bound and every refusal is provable at a desk.
 *
 * Two properties are load-bearing rather than stylistic:
 *
 * - **Nothing is trusted before it is bounded.** A frame arrives off a socket,
 *   where no schema runs, so `decodeRequest` re-checks every rule the schema
 *   states rather than assuming a well-behaved peer.
 * - **A refusal carries a code from a closed set and never a message.** An
 *   exception string, a file path, a host name or a token cannot leave through a
 *   field that can only hold one of `ERROR_CODES`. See the schema's own note on
 *   why this is stricter than the cognition wire's free-text refusal.
 */

/** The one protocol generation. A frame naming any other is refused, not read. */
const PROTOCOL_VERSION = 1

/**
 * Longest frame this protocol will carry, in bytes.
 *
 * The largest legal frame in this generation is a status report with both ids at
 * their full length, which is 298 bytes, so 8 KiB is generous by a factor of
 * twenty-seven while still being a real bound - two orders of magnitude tighter
 * than the cognition wire's 256 KiB, which is sized for a whole perception rather
 * than for a lifecycle question.
 *
 * It is stated here, with the rest of the protocol's bounds, rather than in the
 * reader that will enforce it: the number is a fact about the contract, so both
 * runtimes and every future framing layer have one place to read it from.
 * `protocol.test.js` pins that every frame the encoder can produce fits inside it
 * with room to spare, which is what makes the margin above a measurement rather
 * than a claim.
 */
const MAX_FRAME_BYTES = 8192

/** Longest a requestId or agentId may be, in characters. */
const MAX_ID_CHARS = 64

/**
 * What an id may contain. Deliberately narrow: an id is echoed into a frame and
 * into logs, so a newline would break the framing and a path separator or a
 * space is how a local path or a machine name would arrive in something that
 * gets written down.
 */
const ID_PATTERN = /^[A-Za-z0-9._:-]+$/

/** Minecraft's own account-name rule, which is what makes a login possible at all. */
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/

/** Every lifecycle state, in the order a life passes through them. */
const LIFECYCLE_STATES = Object.freeze([
  'connecting',
  'loggedIn',
  'ready',
  'dead',
  'disconnected',
  'stopping',
  'failed'
])

/** Every operation a controller may ask for. */
const OPERATIONS = Object.freeze(['handshake', 'status', 'shutdown'])

/** Every refusal, as a closed set. */
const ERROR_CODES = Object.freeze([
  'unsupportedProtocol',
  'malformedFrame',
  'frameTooLarge',
  'unknownOperation',
  'invalidField',
  'duplicateRequestId',
  'tooManyRequests',
  'handshakeRequired',
  'wrongAgent',
  'shuttingDown',
  'timeout'
])

/** Whether `value` is a bounded id the protocol will carry. */
function isControlId (value) {
  return typeof value === 'string' &&
    // Counted in code points, matching the schema's maxLength, rather than in
    // UTF-16 units - which would measure a non-BMP character double and let one
    // runtime accept an id the other refuses.
    [...value].length <= MAX_ID_CHARS &&
    ID_PATTERN.test(value)
}

/** Whether `value` is a username that could actually log in. */
function isUsername (value) {
  return typeof value === 'string' && USERNAME_PATTERN.test(value)
}

/** Whether `value` is a plain JSON object rather than an array, null or a scalar. */
function isPlainObject (value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `value` is a whole number at or above zero, as the schema requires. */
function isCount (value) {
  return Number.isSafeInteger(value) && value >= 0
}

/**
 * Reads one request line.
 *
 * Returns `{ ok: true, request }`, or `{ ok: false, code, requestId }` where
 * `requestId` is present only when the frame carried a readable one - a refusal
 * must never echo an id the process did not receive.
 *
 * The order of the checks is load-bearing rather than tidy: the protocol
 * generation is settled before any other field is read, because a later
 * generation may spell the same field differently and a value read under the
 * wrong generation is worse than a refusal.
 */
function decodeRequest (line) {
  let raw
  try {
    raw = JSON.parse(line)
  } catch {
    return { ok: false, code: 'malformedFrame' }
  }
  if (!isPlainObject(raw)) return { ok: false, code: 'malformedFrame' }

  // Echoed on every refusal below, so a controller can retire the right request.
  const requestId = isControlId(raw.requestId) ? raw.requestId : undefined

  if (raw.protocol !== PROTOCOL_VERSION) {
    return { ok: false, code: 'unsupportedProtocol', requestId }
  }
  if (!isControlId(raw.requestId) || !isControlId(raw.agentId)) {
    return { ok: false, code: 'invalidField', requestId }
  }
  if (!OPERATIONS.includes(raw.op)) {
    return { ok: false, code: 'unknownOperation', requestId }
  }
  // Extra data is refused rather than ignored: a field this generation does not
  // know is a controller believing something the process will not do.
  const known = new Set(['protocol', 'requestId', 'agentId', 'op'])
  if (Object.keys(raw).some((key) => !known.has(key))) {
    return { ok: false, code: 'invalidField', requestId }
  }
  return {
    ok: true,
    request: { op: raw.op, protocol: raw.protocol, requestId: raw.requestId, agentId: raw.agentId }
  }
}

/**
 * Reads one response line, for a controller and for the conformance tests.
 *
 * The process itself never calls this - it writes responses and reads requests -
 * but the shapes it writes are only worth pinning if something independent can
 * refuse a malformed one, and a future JVM controller decodes exactly this.
 */
function decodeResponse (line) {
  let raw
  try {
    raw = JSON.parse(line)
  } catch {
    return { ok: false, code: 'malformedFrame' }
  }
  if (!isPlainObject(raw)) return { ok: false, code: 'malformedFrame' }
  if (raw.protocol !== PROTOCOL_VERSION) return { ok: false, code: 'unsupportedProtocol' }
  if (!isControlId(raw.agentId)) return { ok: false, code: 'invalidField' }

  // A refusal carries no op, which is what tells the two frames apart.
  if (raw.op === undefined) {
    if (!ERROR_CODES.includes(raw.error)) return { ok: false, code: 'invalidField' }
    if (raw.requestId !== undefined && !isControlId(raw.requestId)) {
      return { ok: false, code: 'invalidField' }
    }
    return noUnknownKeys(raw, ['protocol', 'requestId', 'agentId', 'error'])
      ? { ok: true, response: raw }
      : { ok: false, code: 'invalidField' }
  }

  if (!isControlId(raw.requestId)) return { ok: false, code: 'invalidField' }
  if (!OPERATIONS.includes(raw.op)) return { ok: false, code: 'unknownOperation' }
  if (!LIFECYCLE_STATES.includes(raw.state)) return { ok: false, code: 'invalidField' }

  const envelope = ['protocol', 'requestId', 'agentId', 'op', 'state']
  if (raw.op === 'handshake') {
    if (!isUsername(raw.username)) return { ok: false, code: 'invalidField' }
    return noUnknownKeys(raw, [...envelope, 'username'])
      ? { ok: true, response: raw }
      : { ok: false, code: 'invalidField' }
  }
  if (raw.op === 'status') {
    if (!isCount(raw.uptimeMs) || !isCount(raw.stateMs) || !isCount(raw.requestsHandled)) {
      return { ok: false, code: 'invalidField' }
    }
    return noUnknownKeys(raw, [...envelope, 'uptimeMs', 'stateMs', 'requestsHandled'])
      ? { ok: true, response: raw }
      : { ok: false, code: 'invalidField' }
  }
  // shutdown: the state is fixed, because there is only one shutdown to report.
  if (raw.state !== 'stopping') return { ok: false, code: 'invalidField' }
  return noUnknownKeys(raw, envelope)
    ? { ok: true, response: raw }
    : { ok: false, code: 'invalidField' }
}

/**
 * Whether `raw` carries no key outside `allowed`.
 *
 * Only the unknown-key half of the contract: that every *required* field is
 * present is settled by the checks above each call site, which have to run
 * anyway because a present field can still hold the wrong thing.
 */
function noUnknownKeys (raw, allowed) {
  return Object.keys(raw).every((key) => allowed.includes(key))
}

/**
 * The canonical line for a frame, without its newline.
 *
 * Key order is the schema's own declaration order with the `op` tag first, which
 * is what both the JVM's kotlinx-serialization and Rust's serde emit for an
 * internally tagged union - so the shared fixtures round-trip byte-for-byte on
 * every side rather than only validating.
 */
function encodeLine (frame) {
  return JSON.stringify(frame)
}

/** The answer to a handshake: the protocol is agreed and the process names itself. */
function handshakeAccepted ({ requestId, agentId, state, username }) {
  return { op: 'handshake', protocol: PROTOCOL_VERSION, requestId, agentId, state, username }
}

/** The answer to a status request, which is also this protocol's correlated ping. */
function statusReport ({ requestId, agentId, state, uptimeMs, stateMs, requestsHandled }) {
  return {
    op: 'status',
    protocol: PROTOCOL_VERSION,
    requestId,
    agentId,
    state,
    uptimeMs,
    stateMs,
    requestsHandled
  }
}

/** The answer to a shutdown, written before anything is closed. */
function shutdownAccepted ({ requestId, agentId }) {
  return { op: 'shutdown', protocol: PROTOCOL_VERSION, requestId, agentId, state: 'stopping' }
}

/**
 * A refusal.
 *
 * `requestId` is omitted when the frame carried none the process could read, so
 * the field's presence means "this is about that request" rather than "a request
 * happened". An unknown `code` is impossible to send: it is coerced to
 * `malformedFrame` rather than put on the wire, because a caller that reached
 * here with a typo has a bug and a peer should still get a legal frame.
 */
function refusal ({ requestId, agentId, code }) {
  const error = ERROR_CODES.includes(code) ? code : 'malformedFrame'
  const frame = { protocol: PROTOCOL_VERSION }
  if (requestId !== undefined) frame.requestId = requestId
  frame.agentId = agentId
  frame.error = error
  return frame
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  MAX_ID_CHARS,
  ID_PATTERN,
  USERNAME_PATTERN,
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
}
