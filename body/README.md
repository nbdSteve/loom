# The body-control protocol, Node side

This package is the Node half of Loom's **body-control** contract: the versioned,
newline-delimited JSON protocol a body process is driven over.

It is currently the contract and nothing else - one pure module, `src/protocol.js`,
which decodes a frame, encodes a frame, and refuses everything the contract forbids.
There is no socket here, no Mineflayer, no process to run, and nothing is wired into
the Paper plugin.
**This PR does not replace the Villager body**, and Loom's runtime does not know this
package exists.
The process that opens a loopback socket and drives a real player comes in a later
slice; the contract lands first so both runtimes are already agreed on the wire before
either of them speaks it.

## Build and test

```sh
cd body
npm ci          # installs exactly the committed lockfile
npm run check   # lint (standard) + tests (node:test)
```

There is no build step - the package is plain CommonJS - and no network is touched by
the tests.
`npm run format` applies `standard --fix`.

Node 20.11 or newer, as `package.json` states.
The tests run under the built-in `node:test` runner, invoked as bare `node --test`:
on Node 25 a directory positional such as `node --test test/` is `require()`d rather
than scanned, so it fails with `MODULE_NOT_FOUND`.

## What is in here

- `src/protocol.js` - every bound the contract states, and the codec that enforces
  them. It is pure: no `require`, no I/O, no clock. The bounds are declared here
  rather than in the reader that will enforce them, because they are facts about the
  contract and a future framing layer needs one place to read them from.
- `test/protocol.test.js` - focused codec tests, including that the longest frame the
  encoder can produce fits well inside `MAX_FRAME_BYTES`, that an id is bounded in
  code points rather than UTF-16 units, and that a refusal can only carry a code from
  the closed set.
- `test/conformance.test.js` - the shared corpus. Every fixture under
  `../contract/fixtures/body-control` is decoded, every valid one is re-encoded to
  the same bytes, every invalid one is refused, and each is refused for the reason
  its name gives. A fixture this file cannot classify fails the suite.

## The contract itself

`../contract/body-control.schema.json` is the single source of truth, and it is a
**separate document from `../contract/loom.schema.json`**: that one carries what an
agent perceives and decides, this one carries only whether a body process is alive,
which lifecycle state it is in, and when to stop. The two share no vocabulary.

Three hand-written descriptions of one wire, none generated from the schema:

| Description | Conformance test |
| --- | --- |
| `src/protocol.js` | `test/conformance.test.js` |
| `../plugin/src/main/kotlin/dev/loom/bodycontrol/BodyControl.kt` | `BodyControlConformanceTest` |
| the schema | validated by the JVM test with a real JSON Schema validator |

The fixtures are the only thing keeping them in step, which is the same discipline the
perception/decision contract uses and the reason for it: a generated binding would
only prove the generator ran.
Adding a case to the contract means adding a fixture, and both suites fail until both
codecs follow it.

Fixtures are stored as compact JSON on one line with **no trailing newline**, and in
the exact key order both encoders emit - `op` first, since union tagging is internal.
The round-trip tests compare bytes, so reformatting a fixture breaks them.

## Two bounds worth knowing before changing anything

**Every bound is re-checked at decode, because nothing on this wire is
schema-validated at runtime.** `minLength`, `maxLength`, `pattern`, `minimum` and
every `const` in the schema are rules a socket walks straight past. Each runtime
states each bound once, for itself, and the fixtures prove the two statements agree.

**A refusal's `error` is a closed enum, never a message.** This is the one place the
body-control protocol is deliberately stricter than the cognition wire's free-text
refusal: an exception string, a file path, a machine name or a token structurally
cannot reach a controller or a log through a field that can only hold one of eleven
words. `refusal()` coerces a code it does not recognise to `malformedFrame` rather
than passing it through, and both suites sweep a path, a host name and a transport
error string against that.
