'use strict'

/**
 * The seven lifecycle states a body passes through, and the only legal moves
 * between them.
 *
 * This module observes; it decides nothing. It has no Mineflayer import and no
 * clock of its own, so every transition and every duration is provable at a desk.
 *
 * **`loggedIn` is a state of its own because a dead identity never reaches
 * `ready`.** In offline mode the account uuid is derived from the username, so a
 * body that died and reconnects is the same player - it arrives on the death
 * screen with no health, `death` fires immediately, and `spawn` never comes.
 * Waiting on `spawn` to decide a body is up therefore hangs forever on exactly
 * the case that matters most, which is why `connecting -> loggedIn -> dead` is a
 * legal path and `connecting -> dead` is not: the login always precedes the death.
 *
 * **`dead -> ready` is legal, and that is not a permadeath policy being written
 * here.** With `respawn: false` nothing in this process respawns a body, so the
 * move can only happen if the server itself put the player back in the world. The
 * machine reports what happened rather than refusing to describe it; whether an
 * agent that died is finished is Loom's rule, decided above this process.
 *
 * `stopping` is the one terminal state, which is what makes a shutdown's single
 * final report a property of the type rather than of the shutdown code.
 */

const TRANSITIONS = Object.freeze({
  connecting: Object.freeze(['loggedIn', 'disconnected', 'stopping', 'failed']),
  loggedIn: Object.freeze(['ready', 'dead', 'disconnected', 'stopping', 'failed']),
  ready: Object.freeze(['dead', 'disconnected', 'stopping', 'failed']),
  dead: Object.freeze(['ready', 'disconnected', 'stopping', 'failed']),
  disconnected: Object.freeze(['stopping', 'failed']),
  failed: Object.freeze(['stopping']),
  stopping: Object.freeze([])
})

/** The state every body starts in, before a socket has been opened. */
const INITIAL_STATE = 'connecting'

/** Why a transition did not happen. */
const REFUSALS = Object.freeze({
  /** The name is not a lifecycle state at all - a caller bug. */
  unknown: 'unknown',
  /** Already there. Repeating an event is not an error; nothing moved. */
  same: 'same',
  /** A real state, but not reachable from here. */
  notAllowed: 'notAllowed'
})

class Lifecycle {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now] a monotonic millisecond clock. Monotonic
   *   rather than wall-clock because both durations the protocol reports must
   *   never go backwards, and a wall clock can be set while a body is alive.
   */
  constructor ({ now = () => Math.round(performance.now()) } = {}) {
    this.clock = now
    this.startedAt = this.clock()
    this.enteredAt = this.startedAt
    this.state = INITIAL_STATE
  }

  /** Milliseconds since the body was created, as a whole number at or above zero. */
  get uptimeMs () {
    return this.elapsedSince(this.startedAt)
  }

  /** Milliseconds in the current state, on the same terms. */
  get stateMs () {
    return this.elapsedSince(this.enteredAt)
  }

  /**
   * Moves to `next` if that is legal.
   *
   * Answers `{ moved: true, from, to }`, or `{ moved: false, from, to, refusal }`
   * with one of `REFUSALS`. Nothing throws: an event arriving in an order this
   * machine did not expect is a fact to record, not a reason to end a process that
   * is holding a live Minecraft connection.
   */
  to (next) {
    const from = this.state
    if (!Object.hasOwn(TRANSITIONS, next)) {
      return { moved: false, from, to: next, refusal: REFUSALS.unknown }
    }
    if (next === from) {
      return { moved: false, from, to: next, refusal: REFUSALS.same }
    }
    if (!TRANSITIONS[from].includes(next)) {
      return { moved: false, from, to: next, refusal: REFUSALS.notAllowed }
    }
    this.state = next
    this.enteredAt = this.clock()
    return { moved: true, from, to: next }
  }

  /** Whether the body has reached the one state nothing leaves. */
  get isTerminal () {
    return TRANSITIONS[this.state].length === 0
  }

  /** A whole non-negative count of milliseconds since `at`. */
  elapsedSince (at) {
    return Math.max(0, Math.round(this.clock() - at))
  }
}

module.exports = { Lifecycle, TRANSITIONS, INITIAL_STATE, REFUSALS }
