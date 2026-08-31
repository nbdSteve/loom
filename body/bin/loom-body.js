#!/usr/bin/env node
'use strict'

/**
 * The body process's entry point: read the configuration, start one body, and stop
 * it once, whatever ends it.
 *
 * Configuration is environment only, and every value is explicit rather than
 * discovered. There is no credential to configure: the body connects in offline
 * mode to a loopback server, which is the whole of why this file has nothing to
 * read a secret out of.
 *
 *   LOOM_BODY_AGENT_ID        required. 1-64 of [A-Za-z0-9._:-]
 *   LOOM_BODY_USERNAME        required. 3-16 of [A-Za-z0-9_]
 *   LOOM_BODY_MC_HOST         default 127.0.0.1. A loopback literal, never a name
 *   LOOM_BODY_MC_PORT         default 25565
 *   LOOM_BODY_MC_VERSION      optional. Negotiated by Mineflayer when unset
 *   LOOM_BODY_CONTROL_HOST    default 127.0.0.1. A loopback literal, never a name
 *   LOOM_BODY_CONTROL_PORT    required
 *
 * Everything this file writes is bounded: a lifecycle state from the protocol's own
 * closed set, the name of one refused configuration field, or a closed startup code.
 * Neither a value, a path, a host name nor a transport error's own text is ever
 * printed, because a body process's output is a log somebody keeps.
 *
 * What it deliberately does *not* do is decide anything. A disconnected body is left
 * disconnected rather than reconnected, since when and whether to come back is the
 * controller's call and a reconnect loop here would be gameplay policy in the one
 * place that must hold none. The exits it does own are process lifecycle rather than
 * gameplay: a `failed` body has no connection left to control, a signal is the host
 * asking this process to go away, and a body that has begun stopping - by whichever
 * of those routes, or over the control channel - is a process with nothing left to do.
 * All three end at `leave`, which is the only place this process exits from.
 */

const fs = require('node:fs')

/** The file descriptor every line here is written to, synchronously. See `say`. */
const STANDARD_ERROR = 2

/** Exit status for a configuration this process will not run. */
const EXIT_UNCONFIGURED = 2

/** Exit status for a body whose Minecraft connection failed. */
const EXIT_FAILED = 1

/** Default Minecraft server port, and the one a disposable Paper server uses. */
const DEFAULT_MINECRAFT_PORT = 25565

/** Loopback, spelled as an address rather than as a name a resolver answers for. */
const DEFAULT_LOOPBACK_HOST = '127.0.0.1'

/** The fixed code for a startup failure with no safe, recognised code. */
const UNAVAILABLE = 'unavailable'

/** Control-channel startup codes that may be written. */
const CONTROL_CHANNEL_FAILURE_CODES = Object.freeze([
  'EACCES',
  'EADDRINUSE',
  'EADDRNOTAVAIL'
])

/**
 * Reads a port from the environment.
 *
 * A malformed value becomes `NaN` rather than a throw of its own, so that the one
 * place that refuses a configuration is `createBody` and the message names the field
 * rather than repeating what was in the variable.
 */
function portFrom (value, fallback) {
  if (value === undefined) return fallback
  return /^\d+$/.test(value) ? Number(value) : Number.NaN
}

/**
 * Says one bounded line, synchronously.
 *
 * `process.stderr.write` queues into libuv when standard error is a pipe, which is
 * what it is whenever anything is collecting this process's output - so a line
 * written that way can still be in flight when the process exits below, and the last
 * thing a stopping body said would be the thing that got lost. A closed descriptor
 * throws rather than reporting, and there is nowhere left to report it to.
 */
function say (line) {
  try {
    fs.writeSync(STANDARD_ERROR, `${line}\n`)
  } catch {}
}

function controlChannelFailureCode (failure) {
  return CONTROL_CHANNEL_FAILURE_CODES.includes(failure?.code)
    ? failure.code
    : UNAVAILABLE
}

let body
let leaving = false

/**
 * One bounded line per transition, and the one place a state is printed.
 *
 * Both terminal states end the process, and `stopping` is the one that matters most
 * for how long that takes: it is the state a control-channel shutdown reaches, and
 * left to the event loop it waited on whatever handle happened to be outstanding.
 * A shutdown sent after the Minecraft connection had already dropped took the
 * control channel's whole idle timeout - 30 s of a mute process still holding the
 * username it logged in with, on a channel already refusing connections.
 */
function report (state) {
  say(`loom body ${body.agentId}: ${state}`)
  if (state === 'failed') leave(EXIT_FAILED)
  if (state === 'stopping') leave(0)
}

/**
 * Stops once and exits, however this process came to be ending.
 *
 * The exit is explicit rather than left to the event loop draining, because a
 * Mineflayer client leaves timers and a socket of its own behind - a body stopped
 * before it ever logged in kept this process alive indefinitely with nothing to
 * show for it. A stopped body must not be able to outlive its own shutdown, so the
 * process ends once `stop` has closed everything Loom owns. Everything this file
 * says is written synchronously, so nothing is lost to exiting here.
 *
 * The first status wins, and the guard is what makes that true: stopping reports
 * `stopping`, which comes back here asking to exit 0, and a failed body's own 1
 * must not be overwritten by the shutdown it just began. `stop` hands back the same
 * promise either way, so nothing is closed twice.
 */
function leave (status) {
  if (leaving) return
  leaving = true
  if (body === undefined) {
    process.exit(status)
    return
  }
  let stopped
  try {
    stopped = body.stop()
  } catch {
    process.exit(status)
    return
  }
  Promise.resolve(stopped).then(
    () => process.exit(status),
    () => process.exit(status)
  )
}

function failUnexpectedly () {
  if (leaving) return
  say(`the loom body failed: ${UNAVAILABLE}`)
  leave(EXIT_FAILED)
}

process.on('uncaughtException', failUnexpectedly)
process.on('unhandledRejection', failUnexpectedly)

const { ConfigurationRefusal, createBody } = require('../src/body')

function main () {
  const env = process.env
  try {
    body = createBody({
      agentId: env.LOOM_BODY_AGENT_ID,
      username: env.LOOM_BODY_USERNAME,
      minecraft: {
        host: env.LOOM_BODY_MC_HOST ?? DEFAULT_LOOPBACK_HOST,
        port: portFrom(env.LOOM_BODY_MC_PORT, DEFAULT_MINECRAFT_PORT),
        version: env.LOOM_BODY_MC_VERSION
      },
      control: {
        host: env.LOOM_BODY_CONTROL_HOST ?? DEFAULT_LOOPBACK_HOST,
        port: portFrom(env.LOOM_BODY_CONTROL_PORT, Number.NaN)
      },
      onState: (state) => report(state)
    })
  } catch (failure) {
    if (failure instanceof ConfigurationRefusal) {
      say(failure.message)
      leave(EXIT_UNCONFIGURED)
    } else {
      say(`the loom body could not start: ${UNAVAILABLE}`)
      leave(EXIT_FAILED)
    }
    return
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => leave(0))
  }

  body.startControl().then(
    () => {
      try {
        body.startClient()
      } catch {
        say(`the loom body could not start its Minecraft client: ${UNAVAILABLE}`)
        leave(EXIT_FAILED)
      }
    },
    (failure) => {
      say(`the loom body could not open its control channel: ${controlChannelFailureCode(failure)}`)
      leave(EXIT_UNCONFIGURED)
    }
  )
}

main()
