'use strict'

const { MAX_FRAME_BYTES } = require('./protocol')

/**
 * Newline-delimited framing, bounded as the bytes arrive.
 *
 * This is the cognition wire's `read_frame` in Node: a line is accumulated
 * chunk-wise and the cap is checked **before** the chunk is added, so an endless
 * line is refused at the bound rather than after it has been buffered. Reading a
 * line with anything that waits for a newline first - `readline`, or splitting a
 * whole buffer - is the mistake this exists to prevent, because a peer that never
 * sends one then decides how much memory the process uses.
 *
 * Two details are less obvious than the cap:
 *
 * - **An over-long line is discarded up to its newline.** Without that, every
 *   later chunk of the same line is refused again, so one oversized frame becomes
 *   a refusal per packet - a flood produced by the defence rather than by the
 *   peer.
 * - **Decoding is fatal.** `Buffer.toString('utf8')` silently substitutes U+FFFD
 *   for invalid bytes, which would turn a corrupt frame into a plausible one, so
 *   a `TextDecoder` in fatal mode is what makes `NOT_UTF8` reachable at all.
 */

/** A line longer than the cap; the rest of it is discarded. */
const TOO_LONG = 'tooLong'
/** Input ended mid-line: what arrived was never a frame. */
const UNTERMINATED = 'unterminated'
/** The bytes of a complete line are not valid UTF-8. */
const NOT_UTF8 = 'notUtf8'

const NEWLINE = 0x0a

class FrameReader {
  constructor (maxBytes = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes
    this.pending = []
    this.pendingBytes = 0
    this.skipping = false
    this.decoder = new TextDecoder('utf8', { fatal: true })
  }

  /**
   * Takes one chunk of bytes and returns every frame it completed, in order.
   *
   * Each frame is `{ line }` for a whole readable line, or `{ unusable }` naming
   * one of `TOO_LONG` / `NOT_UTF8`. Returning a list rather than one frame is
   * what makes a chunk carrying several lines - or none - the ordinary case.
   */
  push (chunk) {
    const frames = []
    let offset = 0
    while (offset < chunk.length) {
      const newlineAt = chunk.indexOf(NEWLINE, offset)
      const end = newlineAt === -1 ? chunk.length : newlineAt
      this.absorb(chunk.subarray(offset, end), frames)
      if (newlineAt === -1) break
      this.complete(frames)
      offset = newlineAt + 1
    }
    return frames
  }

  /**
   * Reports what was left when the peer stopped sending.
   *
   * A partial line is `UNTERMINATED` - it was never a frame - while a line
   * already refused as `TOO_LONG` says nothing more, because the refusal that
   * discarded it has been sent.
   */
  end () {
    if (this.skipping || this.pendingBytes === 0) return null
    this.discard()
    return { unusable: UNTERMINATED }
  }

  /** Adds the bytes of a line-so-far, or refuses them at the cap. */
  absorb (slice, frames) {
    if (this.skipping) return
    if (this.pendingBytes + slice.length > this.maxBytes) {
      frames.push({ unusable: TOO_LONG })
      this.discard()
      this.skipping = true
      return
    }
    this.pending.push(slice)
    this.pendingBytes += slice.length
  }

  /** Turns the accumulated bytes into a line, now that a newline has arrived. */
  complete (frames) {
    if (this.skipping) {
      this.skipping = false
      return
    }
    const bytes = Buffer.concat(this.pending)
    this.discard()
    try {
      frames.push({ line: this.decoder.decode(bytes) })
    } catch {
      frames.push({ unusable: NOT_UTF8 })
    }
  }

  /** Forgets the line-so-far. */
  discard () {
    this.pending = []
    this.pendingBytes = 0
  }
}

module.exports = { FrameReader, TOO_LONG, UNTERMINATED, NOT_UTF8 }
