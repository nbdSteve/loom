# The Loom body process, and the Node side of the body-control protocol

This package is two things: the **body process**, one persistent Mineflayer player
driven over a loopback control channel, and the Node half of Loom's **body-control**
contract, which is the versioned newline-delimited JSON protocol it is driven over.

**It is inert, and nothing in Loom speaks to it.**
No Paper wiring exists yet: the plugin does not start this process, does not connect to
its control channel, and does not know this package exists.
**This package does not replace the Villager body.**
`/loombody` is unchanged and the Villager body is still the only body Loom's runtime
drives; the Paper runtime wiring, and the cutover that eventually retires the Villager,
come in later slices.
What lands here is the foundation both of those need: a process that can be started,
asked how it is, and told to stop, and a contract two runtimes already agree on before
either of them speaks it in anger.

## Build and test

```sh
cd body
npm ci          # installs exactly the committed lockfile
npm run check   # lint (standard) + tests (node:test)
```

There is no build step - the package is plain CommonJS - and no network beyond loopback
is touched by the tests: they need no Paper server, no Minecraft account and no
credential of any kind.
`npm run format` applies `standard --fix`.

Node 22 or newer, as `package.json` states.
The tests run under the built-in `node:test` runner, invoked as bare `node --test`:
on Node 25 a directory positional such as `node --test test/` is `require()`d rather
than scanned, so it fails with `MODULE_NOT_FOUND`.

## Running it against a disposable Paper server

The process is configured by environment only, and every value is explicit rather than
discovered.
There is nothing here that reads a secret: the body logs in with `auth: 'offline'` to a
loopback address, which is the whole of its authentication.

| Variable | |
| --- | --- |
| `LOOM_BODY_AGENT_ID` | required. 1 to 64 of `[A-Za-z0-9._:-]` |
| `LOOM_BODY_USERNAME` | required. 3 to 16 of `[A-Za-z0-9_]`, which is Minecraft's own rule |
| `LOOM_BODY_MC_HOST` | default `127.0.0.1`. A loopback literal, never a name |
| `LOOM_BODY_MC_PORT` | default 25565 |
| `LOOM_BODY_MC_VERSION` | optional. Negotiated by Mineflayer when unset, which needs a server-list ping |
| `LOOM_BODY_CONTROL_HOST` | default `127.0.0.1`. A loopback literal, never a name |
| `LOOM_BODY_CONTROL_PORT` | required |

The server it connects to must be **disposable**, in **offline mode**, and bound to
loopback, which in `server.properties` is `online-mode=false` and
`server-ip=127.0.0.1`.
Offline mode is what lets a bounded username log in with no credential; it also means
anything that can reach the port can be that player, which is why the address is a
loopback literal and why the server is one you can throw away.

**Set `LOOM_BODY_MC_VERSION` unless the server answers a server-list ping.**
With no version configured, Mineflayer negotiates one by pinging the server first, so a
server with `enable-status=false` resets that ping and the login never happens.
Because everything this process says is bounded, all an operator gets for it is
`failed`, with no attempt recorded on the server side either - a real run lost its first
attempt to exactly this and had to diagnose it with a separate probe.
Naming the version (`LOOM_BODY_MC_VERSION=1.21.1`) skips the ping altogether and needs
nothing of the server; `enable-status=true` is the other way, and the more fragile one,
since it is a setting a hardened disposable server is likely to have turned off.

```sh
cd body
LOOM_BODY_AGENT_ID=loom.demo.body \
LOOM_BODY_USERNAME=loom_demo \
LOOM_BODY_CONTROL_PORT=25585 \
  npm start
```

Every line it writes is bounded: one lifecycle state per transition, the name of the
one configuration field it refused, or a closed startup code.
A value, a path, a host name and a transport error's own text are all deliberately
absent, because a body process's output is a log somebody keeps.

Drive it over the control channel, on one connection, since a handshake is per
connection and each `requestId` may be used once:

```sh
{ printf '{"op":"handshake","protocol":1,"requestId":"h1","agentId":"loom.demo.body"}\n'
  sleep 1
  printf '{"op":"status","protocol":1,"requestId":"s1","agentId":"loom.demo.body"}\n'
  sleep 1
  printf '{"op":"shutdown","protocol":1,"requestId":"x1","agentId":"loom.demo.body"}\n'
  sleep 1
} | nc 127.0.0.1 25585
```

A `status` answer carries the lifecycle state and three counts; a `shutdown` is answered
`stopping` **before** anything closes, and then the Minecraft connection, the control
channel and the process itself go, in that order.
`SIGINT` and `SIGTERM` do the same thing without a frame.
Keep a connection busier than `CONTROL_IDLE_MS` (30 s) or the body closes it with
`timeout`, which is the protocol's own word for a controller that stopped saying
anything.

## What is in here

- `src/body.js` - the process: the configuration it refuses, the Mineflayer options it
  chooses, the lifecycle it follows, and the bounded control server. See the rules
  below before changing it.
- `bin/loom-body.js` - the executable. Reads the environment, starts one body, and
  stops it once however this process came to be ending.
- `src/protocol.js` - every bound the contract states, and the codec that enforces
  them. It is pure: no `require`, no I/O, no clock. The bounds are declared here
  rather than in the reader that enforces them, because they are facts about the
  contract and every reader of it needs one place to read them from.
- `test/body.test.js` - the process, driven the way a controller drives it: over a real
  loopback socket, against a fake Mineflayer client that emits exactly the events the
  real one emits. The client is fake and the socket is not, because the two halves fail
  in different ways - a lifecycle is Mineflayer's event order and can be stated at a
  desk, while framing, flood behaviour and a deterministic close are socket behaviour,
  and a mock that is not a socket cannot express them.
- `test/entry.test.js` - the executable, run as a process, because that is the only
  place two of its properties exist: an exit status, and a signal.
- `test/protocol.test.js` - focused codec tests, including that the longest frame the
  encoder can produce fits well inside `MAX_FRAME_BYTES`, that an id is bounded in
  code points rather than UTF-16 units, that a refusal can only carry a code from
  the closed set, that a builder refuses what its own decoder would refuse, that a
  member named twice is refused on the bytes before anything is parsed, and that the
  three status counts are bounded against each other as well as one at a time.
- `test/conformance.test.js` - the shared corpus. Every valid fixture is decoded and
  re-encoded to the same bytes, every invalid fixture is refused for the reason its
  name gives, and the numeric-spelling cases are swept separately. A fixture this file
  cannot classify fails the suite.

## Rules the process depends on

**It holds no policy, and that is what it is for.**
The whole Mineflayer subscription is five lifecycle events - `login`, `spawn`, `death`,
`end`, `error` - and nothing else: no tick listener, no physics, no chat, so this process
cannot choose a meal, a threat, a resource, a target, a route, or a fight, and cannot do
repeated work of its own.
No action plugin is installed either, and none belongs here: pathfinder, auto-eat, PVP,
collectblock and tool all decide things, and every one of those decisions is the mind's.
A disconnected body is left disconnected rather than reconnected, because when and
whether to come back is the controller's call and a reconnect loop here would be
gameplay policy in the one place that must hold none.

**`respawn: false` is set explicitly, because Mineflayer defaults it to true.**
Left alone, coming back to life would be a decision this process took by omission, which
is exactly the kind of decision it may not take.
It is pinned in a test rather than trusted to the option list.

**A lifecycle is not a wait for `spawn`.**
A body that logs in already dead gets `login` then `death` with no `spawn` at all, so a
process that reported readiness on `spawn` alone would sit in `connecting` through a
whole death.
Every state in `LIFECYCLE_STATES` is reached from the event that actually means it.

**Only a loopback literal is accepted, to bind or to connect, and the *name*
`localhost` is refused.**
A name means whatever the host's resolver last said, and the one thing this process must
be able to promise is that neither the player nor the control channel left the machine.

**`bot.end` and not `bot.quit`, and the lifecycle listeners stay attached.**
`quit` is a plugin function Mineflayer injects during login, while `end` is defined on
the bot at construction, so a body stopped while still connecting - which is every body
whose server is not there - had no `quit` to call and left its socket open.
Removing the listeners on the way out is the other half of the same mistake: it takes
Mineflayer's own `error` listener with them, after which a late client error is an
uncaught exception rather than a disconnection.
Leaving them attached is safe because the lifecycle is terminal at `stopping`.

**A stopped body must not outlive its own shutdown, so `bin/loom-body.js` exits
explicitly.**
No teardown route frees the Node event loop: a real client leaves two sockets and two
timers behind, and a body stopped before it ever logged in kept its process alive
indefinitely with nothing to show for it.
**Every route out therefore ends at `leave`, including a `stopping` reached over the
control channel**, and the first status given to it is the one the process exits with.
Reaching `leave` only from `failed` and from a signal was not a smaller version of that
rule but a different one: a shutdown then had to wait for whatever handle happened to be
outstanding, and a real run measured a shutdown sent after the Minecraft connection had
already dropped taking the whole of `CONTROL_IDLE_MS` - 30 s of a mute process holding
the username it logged in with, on a control channel already refusing connections -
against 11 ms for the same shutdown from `ready`.
That is why `createBody`'s `stop` puts its promise in place *before* announcing
`stopping`: the entry point answers that transition by stopping, and a listener that
re-enters must be handed the same promise rather than close everything a second time.
Everything that file says is written with `fs.writeSync`, because
`process.stderr.write` queues into libuv when standard error is a pipe and the last
thing a stopping body says is exactly the line that would be lost to the exit.

**One bad channel is not a reason to abandon a live player.**
The process admits at most `MAX_CONTROL_CONNECTIONS` (32) control connections at once, and an excess connection is refused `tooManyRequests` and closed.
A connection is closed after `MAX_REFUSALS_PER_CONNECTION` (8) refusals or `CONTROL_IDLE_MS` (30 s) of silence, and one connection is remembered for at most `MAX_TRACKED_REQUESTS` (64) request ids, past which a further id is refused `tooManyRequests` and never recorded - so duplicate detection stays exact for every id the process did accept, and a flood is bounded in bytes, in answers and in memory.
The process itself carries on, and the control channel keeps serving other connections.
A `shutdown` is different: it is answered before anything closes, and anything pipelined
behind it is told `shuttingDown` on the socket it is still holding rather than served or
dropped silently.

## The contract itself

`../contract/body-control.schema.json` is the single source of truth, and it is a
**separate document from `../contract/loom.schema.json`**: that one carries what an
agent perceives and decides, this one carries only whether a body process is alive,
which lifecycle state it is in, and when to stop. The contracts define separate message
types, and neither codec imports the other contract's bindings.

Three hand-written descriptions of one wire, none generated from the schema:

| Description | Conformance test |
| --- | --- |
| `src/protocol.js` | `test/conformance.test.js` |
| `../plugin/src/main/kotlin/dev/loom/bodycontrol/` (`BodyControl.kt` + `BodyControlCodec.kt`) | `BodyControlConformanceTest` |
| the schema | validated by the JVM test with a real JSON Schema validator |

The shared corpus is what keeps them in step, which is the same discipline the
perception/decision contract uses and the reason for it: a generated binding would
only prove the generator ran. A schema-shaped case belongs in a valid or invalid
fixture, and both suites fail until both codecs follow it. Numeric spellings that
cannot round-trip to their original bytes belong in `numeric-spellings.json`, described
below.

Every fixture is compact JSON on one line with **no trailing newline**. Valid fixtures
use the exact key order both encoders emit - `op` first on internally tagged frames.
The valid round-trip checks and the corpus-format checks make reformatting any fixture
fail.

## Six bounds worth knowing before changing anything

**Every bound is re-checked at decode, because nothing on this wire is
schema-validated at runtime.** `minLength`, `maxLength`, `pattern`, `minimum` and
`maximum`, along with every `const` in the schema, are rules a socket walks straight
past. Each runtime states each bound once, for itself, and the conformance corpus
proves the two statements agree.

**A frame is never encoded unchecked, so what a builder writes is what a decoder would
accept.** There is no `encodeLine`: `encodeRequest` and `encodeResponse` feed the line
they produced back through their own decoder and throw
`the body-control protocol will not carry this frame: <code>` if it comes back refused,
and all four builders route through the same check. The throw carries only the
closed-set code, never the frame. The JVM half needs no equivalent, because there a
frame is a type: every variant's `init` refuses the same bounds, so a frame that cannot
be encoded cannot be constructed either.

**Refusals carry only a closed error code and bounded identifiers.** The first rule is
that `error` is a closed enum, never a message - the one place this protocol is
deliberately stricter than the cognition wire's free-text refusal, since an exception
string, a file path, a machine name or a token structurally cannot pass through a field
that can only hold one of eleven words.
`refusal()` coerces a code it does not recognise to `malformedFrame` rather than passing
it through.
The second is that **every id is validated, in a built frame as well as in a decoded
one**, because a `requestId` or an `agentId` is echoed back into a frame and written
into logs. `ControlId` is `^[A-Za-z0-9._:-]+$`, 1 to 64 code points, so what the bound
rules out includes slashes, backslashes, whitespace, quotes and newlines - which keeps
a POSIX or Windows path, a credential path, and ordinary transport-error text out of
anything that gets written down.
It is deliberately **not** "anything that resembles a machine": a dotted,
whitespace-free token such as `build-host-07.internal.example` **is a legal id**, since
that is the shape an ordinary agent name takes, and narrowing the pattern to refuse one
would refuse legitimate names. Both suites sweep the five illegal shapes through every
id field of every builder, and both pin the dotted token as legal so the bound cannot
be quietly narrowed.

**Two schema rules need checks before binding decode has discarded the evidence.**
A **member named twice** never reaches JSON's data model at all - a parse keeps one of
the two values, drops the other, and reports nothing - so a controller and a body
process reading the same bytes could act on different agents. An **explicit null**
survives a JSON parse, but Kotlin's `explicitNulls = false` binding decode maps
`"requestId":null` to the same absent value as an omitted `requestId`, making a refusal
that named null indistinguishable from one that named no request.
Both runtimes therefore scan the raw line for duplicate names. Node preserves null in
the parsed object and rejects it during field validation; the JVM walks the parse tree
for null before kotlinx-serialization constructs a binding. Those checks are why JVM
callers must use `BodyControlCodec.kt`'s `decodeBodyRequest` / `decodeBodyResponse` /
`decodeBodyError` rather than calling `decodeFromString` directly. No failure message
repeats a member name or value from the frame, since both are peer data.
Only one of the two can be a fixture. A null is a value the JSON Schema data model
has, so `invalid/error-null-request-id.json` is refused by the schema and by both
decoders like any other invalid case. A duplicate never reaches that model at all, and
the JVM suite asserts the schema refuses every file under `invalid`, so a duplicate
fixture would fail that sweep: it is a codec test on both sides by necessity.

**A status count is bounded above at 9007199254740991, which is JavaScript's largest
exactly-representable integer and not the JVM's.** The other end of this wire is a Node
process, so a `Long` the JVM would encode happily is a number this codec cannot read
back: bounding at what the JVM can hold would make a frame legal to the contract and to
one runtime and unreadable to the other. The narrower runtime's bound is the only one
both sides can hold, and each binding states the same number for itself.
Two of the three counts are also bounded *against each other* rather than by a range: a
process starts in a state, so `stateMs` can never exceed `uptimeMs`, and answering the
status request is itself handling one, so `requestsHandled` of zero has miscounted its
own answer. Draft 2020-12 cannot compare two properties, so the first is stated in the
schema as prose and enforced by both codecs; equality stays legal, since a process in
its first state has been there for its whole life.

**A whole number is a value and not a spelling, and that is a bound on how a *literal*
may be written rather than on what it may say.** To JSON Schema 2020-12 and to
`JSON.parse` alike, an `integer` is any number whose fractional part is zero, so `1`,
`1.0`, `1.00` and `1e0` are four spellings of one protocol generation and `1e3` is a
thousand milliseconds. kotlinx-serialization reads an `Int` or a `Long` from the raw
literal *text* instead, so it accepted the exponent spellings and refused the
decimal-point ones - a frame legal to the contract and readable by one runtime and
unreadable by the other, on a wire whose whole purpose is that the two agree.
`IntegralNumbers.kt` is the JVM's statement of the schema's rule, reached through a
file-level `UseSerializers` so that every number on this wire inherits it and a numeric
field added later cannot forget it. Encoding is untouched, which is what keeps the valid
fixtures round-tripping byte-for-byte - and is also why a zero-fraction frame **cannot**
be a valid fixture, for the reason a duplicate member cannot be one: `{"protocol":1.0}`
re-encodes to `{"protocol":1}`, so it would fail the round-trip sweep. The parity is
therefore pinned in code on both sides, and the JVM suite asserts the *schema's* verdict
on the same bytes so the two readings are proven equal rather than asserted to be. A
*fractional* value has no such problem and is an ordinary shared case,
`invalid/response-status-fractional-count.json`.
Each codec first caps a numeric literal at 32 characters, before doing exact arithmetic.
JSON Schema's parsed-number data model cannot express that lexical work bound, so the
schema owns it in its top-level description and each codec enforces it locally.
Within that bound, two things are still refused. A fraction, however it is spelled,
since `1.5e0` is no more a count than `1.5` is. And a literal whose cost is its point.
That guard is two-sided: it refuses `1e2000000000` before constructing a
two-billion-digit integer, and `1e-100000000` before exact integrality checking can
construct a power-of-ten divisor with a hundred million digits. A bound on the
literal's length alone catches neither.
**The positive-side digit count uses the *significant* digits, so neither end of a
mantissa's padding is charged to it.** Counting the digits the literal was *written*
with refused `1.00000000000000000` for its trailing zeros, and counting them after the
shift but before stripping the leading ones refused `0.0000000000000000001e19` - both
spellings of `1`, and both accepted by the schema. Node's pre-materialisation ceiling
is the exact 16 digits of `MAX_COUNT`; the JVM keeps a 20-digit conversion-work ceiling
so representable values can reach the field's own range check. Conversion and that
range check still enforce the same wire maximum.
A mantissa of nothing but zeros is answered before the count and never scaled, because
the exponent cannot change a zero: `0e2000000000` and `0e-9999999999999999999999999`
are legal zeros with neither a number to build nor a bound to check, and the JVM needs
that path for a second reason - `BigDecimal(String)` throws outright when the scale
will not fit an `int`.
The whole set of spellings both runtimes must agree on is checked in one place,
`contract/fixtures/body-control/numeric-spellings.json`, which each suite sweeps over
identical bytes; the JVM side also measures the schema's own verdict on each of them
with a real validator. It is not under `valid`/`invalid` because a valid fixture must
re-encode to its own bytes, which is precisely what a zero-fraction spelling cannot do.
**Both readings are taken from the frame's own bytes, because a parsed number no longer
knows how it was written.** `JSON.parse` answers with the nearest double, so
`9007199254740991.4` arrives as a whole number, and `1.0000000000000000001` and
`0.9999999999999999999` both arrive as exactly `1` - fractions to the schema, invisible
to any check of the value, and not even catchable by comparing against the protocol
version. `spellsWholeNumber` therefore re-reads the literal out of the line, using the
same walk `namesAMemberTwice` uses to skip string literals, and every number on this
wire is checked twice: once as the value it parsed to and once as the text it was
written as. The JVM reads `BigDecimal` for the same reason, so neither runtime inherits
its parser's idea of an integer and the schema's reading is the only one either of them
has.
