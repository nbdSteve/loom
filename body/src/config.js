'use strict'

const net = require('node:net')

const { isControlId, isUsername } = require('./protocol')

/**
 * Everything the process is told, and the rules that make a configuration
 * refusable rather than surprising.
 *
 * **Both addresses must be loopback literals**, the one it binds its control
 * channel to and the one it connects its player to. A body is a process that
 * logs in to a game server and answers commands, so a configuration mistake is
 * the difference between a local experiment and a process on the network; the
 * refusal is therefore in the type of a valid configuration rather than in a
 * deployment note.
 *
 * **A name is not an address.** `localhost` is refused along with every other
 * host name, because what a name resolves to is decided elsewhere - in
 * `/etc/hosts`, in a resolver, in a search domain - and a check that resolves it
 * has verified the answer at one moment rather than the setting. Only a literal
 * in `127.0.0.0/8` or `::1` can be checked by looking at it.
 *
 * **A refusal names the setting and never repeats the value.** A host name or a
 * path handed to this process is exactly the kind of thing that must not travel
 * onward into a log or a protocol frame, so `reason` is built from the variable's
 * own name and the rule it broke.
 */

/** Where the control channel listens, and where the player connects, by default. */
const DEFAULTS = Object.freeze({
  minecraftHost: '127.0.0.1',
  minecraftPort: 25565,
  controlHost: '127.0.0.1',
  controlPort: 8643,
  /**
   * How long a control connection may sit silent before it is closed.
   *
   * A controller holds the channel open between requests, so this is generous
   * next to a request's own latency; what it bounds is a connection nobody is
   * using, which would otherwise occupy one of the few slots the server allows.
   */
  idleTimeoutMs: 30_000
})

/** The Minecraft version a pin may name, if one is given at all. */
const VERSION_PATTERN = /^1\.\d{1,2}(?:\.\d{1,2})?$/

/** Every setting, with the rule each must satisfy. */
const SETTINGS = Object.freeze([
  {
    env: 'LOOM_BODY_AGENT_ID',
    key: 'agentId',
    required: true,
    rule: '1-64 characters of A-Z a-z 0-9 . _ : and -',
    accepts: isControlId
  },
  {
    env: 'LOOM_BODY_USERNAME',
    key: 'username',
    required: true,
    rule: "3-16 characters of A-Z a-z 0-9 and _, which is Minecraft's own rule",
    accepts: isUsername
  },
  {
    env: 'LOOM_BODY_MC_HOST',
    key: 'minecraftHost',
    rule: 'a loopback address literal - 127.x.x.x or ::1, never a host name',
    accepts: isLoopbackAddress
  },
  {
    env: 'LOOM_BODY_MC_PORT',
    key: 'minecraftPort',
    rule: 'a port from 1 to 65535',
    read: readPort,
    accepts: isPort
  },
  {
    env: 'LOOM_BODY_CONTROL_HOST',
    key: 'controlHost',
    rule: 'a loopback address literal - 127.x.x.x or ::1, never a host name',
    accepts: isLoopbackAddress
  },
  {
    env: 'LOOM_BODY_CONTROL_PORT',
    key: 'controlPort',
    rule: 'a port from 1 to 65535',
    read: readPort,
    accepts: isPort
  },
  {
    env: 'LOOM_BODY_IDLE_TIMEOUT_MS',
    key: 'idleTimeoutMs',
    rule: 'a whole number of milliseconds from 1000 to 600000',
    read: readPort,
    accepts: (value) => Number.isSafeInteger(value) && value >= 1000 && value <= 600_000
  },
  {
    env: 'LOOM_BODY_MC_VERSION',
    key: 'version',
    optional: true,
    rule: 'a Minecraft version such as 1.21.1',
    accepts: (value) => VERSION_PATTERN.test(value)
  }
])

/** Whether `value` is an address that cannot leave this machine. */
function isLoopbackAddress (value) {
  if (typeof value !== 'string') return false
  if (net.isIPv4(value)) return value.startsWith('127.')
  if (net.isIPv6(value)) return value === '::1' || value === '0:0:0:0:0:0:0:1'
  return false
}

/** A whole number read strictly: `8643x` and `86.4` are not ports. */
function readPort (text) {
  return /^\d+$/.test(text) ? Number(text) : Number.NaN
}

/** Whether `value` is a port a socket can actually use. */
function isPort (value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= 65_535
}

/**
 * Reads a configuration from an environment.
 *
 * Answers `{ ok: true, config }` or `{ ok: false, reason }`. `env` is passed in
 * rather than read from `process` so the rules are testable without touching the
 * environment the tests themselves run in.
 */
function loadConfig (env) {
  const config = { ...DEFAULTS }
  for (const setting of SETTINGS) {
    const raw = env[setting.env]
    if (raw === undefined || raw === '') {
      if (setting.required) return { ok: false, reason: `${setting.env} is required` }
      if (setting.optional) config[setting.key] = null
      continue
    }
    const value = setting.read ? setting.read(raw) : raw
    if (!setting.accepts(value)) {
      // The rejected value is deliberately not repeated: it may be a host name,
      // a path, or something else this process must not write down.
      return { ok: false, reason: `${setting.env} must be ${setting.rule}` }
    }
    config[setting.key] = value
  }
  if (config.version === undefined) config.version = null
  return { ok: true, config: Object.freeze(config) }
}

module.exports = { loadConfig, isLoopbackAddress, DEFAULTS, SETTINGS, VERSION_PATTERN }
