package dev.loom.bodycontrol

import com.networknt.schema.InputFormat
import com.networknt.schema.JsonSchema
import com.networknt.schema.JsonSchemaFactory
import com.networknt.schema.SpecVersion
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import kotlin.io.path.name
import kotlin.io.path.readText
import kotlin.streams.toList

/**
 * The JVM half of the body-control contract's conformance suite.
 *
 * Independent of the Node half by construction: it reads the same fixtures, but it
 * validates them against `contract/body-control.schema.json` with a real JSON Schema
 * validator and decodes them with hand-written kotlinx-serialization types that share
 * no code with `body/src/protocol.js`. Three descriptions of one wire, agreeing on
 * the same bytes, is the whole point - a generated binding would only prove the
 * generator ran.
 *
 * Four guarantees, each failing the build on drift:
 *
 * 1. Every fixture under `valid` validates against the schema definition its name
 *    names, and every fixture under `invalid` is rejected by it.
 * 2. Every valid fixture round-trips through these types and re-serializes to the
 *    exact bytes of the canonical fixture, so the JVM and Node encoders agree on key
 *    order as well as on shape.
 * 3. Every invalid fixture is refused by these types too, not only by the schema -
 *    which is the guarantee that matters, since nothing on this wire is
 *    schema-validated at runtime.
 * 4. No fixture is skipped: a file this test cannot classify fails it.
 *
 * Everything here goes through the package's own decode and encode functions rather
 * than through a `Json` of its own, because two of the refusals being asserted are made
 * by those functions and not by the types: a member named twice and an explicit null are
 * facts about the bytes that a parse destroys. A test that reached past them would prove
 * the fixtures against a decoder no running process uses.
 */
class BodyControlConformanceTest {
    private val fixtureRoot: Path =
        Paths.get(System.getProperty("user.dir"), "..", "contract").toRealPath()

    private val schemaRoot: JsonObject =
        Json.parseToJsonElement(fixtureRoot.resolve("body-control.schema.json").readText()).jsonObject

    private val factory: JsonSchemaFactory =
        JsonSchemaFactory.getInstance(SpecVersion.VersionFlag.V202012)

    /**
     * A self-contained schema rooted at the named `$defs` entry, carrying the original
     * `$defs` and `$schema` so internal `$ref`s still resolve. The same scoping the
     * perception/decision conformance test performs, for the same reason: a fixture is
     * one frame, so it has to be validated against one definition rather than against
     * a document whose root describes nothing.
     */
    private fun schemaFor(def: String): JsonSchema {
        val defs = schemaRoot["\$defs"]!!.jsonObject
        val rooted =
            buildMap<String, JsonElement> {
                putAll(defs[def]!!.jsonObject)
                put("\$schema", schemaRoot["\$schema"]!!)
                put("\$defs", defs)
            }
        return factory.getSchema(JsonObject(rooted).toString(), InputFormat.JSON)
    }

    private fun fixtureFiles(subdir: String): List<Path> {
        val dir = fixtureRoot.resolve("fixtures").resolve("body-control").resolve(subdir)
        val files =
            Files.list(dir).use { stream ->
                stream.filter { it.toString().endsWith(".json") }.toList().sorted()
            }
        assertTrue(files.isNotEmpty(), "no body-control fixtures found in $dir")
        return files
    }

    /**
     * Which schema definition a fixture describes, from its name.
     *
     * A refusal is what the process writes instead of an answer, so `error-` files are
     * `BodyError` rather than a fourth response variant.
     */
    private fun defFor(path: Path): String? =
        when {
            path.name.startsWith("request-") -> "BodyRequest"
            path.name.startsWith("response-") -> "BodyResponse"
            path.name.startsWith("error-") -> "BodyError"
            else -> null
        }

    /** Canonical bytes are stored without a trailing newline; compare exactly. */
    private fun canonicalText(path: Path): String = path.readText().trimEnd('\n')

    private fun reserialize(
        def: String,
        text: String,
    ): String =
        when (def) {
            "BodyRequest" -> encodeBodyRequest(decodeBodyRequest(text))
            "BodyResponse" -> encodeBodyResponse(decodeBodyResponse(text))
            else -> encodeBodyError(decodeBodyError(text))
        }

    @Test
    fun everyFixtureIsClassified() {
        // A fixture whose name no decoder claims would be silently skipped by every
        // sweep below, which is worse than the case not existing: the corpus would
        // look like it covered something it never tested.
        for (path in fixtureFiles("valid") + fixtureFiles("invalid")) {
            assertTrue(
                defFor(path) != null,
                "${path.name} is named so that no schema definition claims it; " +
                    "prefix it request-, response- or error-",
            )
        }
    }

    @Test
    fun validFixturesConformToSchema() {
        for (path in fixtureFiles("valid")) {
            val def = defFor(path)!!
            val messages = schemaFor(def).validate(canonicalText(path), InputFormat.JSON)
            assertTrue(
                messages.isEmpty(),
                "valid fixture ${path.name} failed $def schema validation: $messages",
            )
        }
    }

    @Test
    fun invalidFixturesAreRejectedBySchema() {
        for (path in fixtureFiles("invalid")) {
            val def = defFor(path)!!
            val messages = schemaFor(def).validate(canonicalText(path), InputFormat.JSON)
            assertFalse(
                messages.isEmpty(),
                "invalid fixture ${path.name} was wrongly accepted by the $def schema",
            )
        }
    }

    @Test
    fun validFixturesRoundTripByteForByte() {
        for (path in fixtureFiles("valid")) {
            val canonical = canonicalText(path)
            assertEquals(
                canonical,
                reserialize(defFor(path)!!, canonical),
                "round-trip of ${path.name} was not byte-identical",
            )
        }
    }

    /**
     * Every invalid fixture is refused where it arrives, not only by the schema.
     *
     * This is the sweep that would actually have caught a bad frame in a running
     * system: `minLength`, `maxLength`, `pattern`, `minimum` and every `const` in the
     * schema are rules a socket walks straight past, so each one is restated as a type
     * rule and this asserts the restatement is complete.
     *
     * Both refusal shapes count. A field of the wrong type or an unknown key fails
     * kotlinx-serialization itself, and a well-typed value outside its bound fails an
     * `init` - so the assertion is that decoding throws, not which exception it throws.
     */
    @Test
    fun invalidFixturesAreRefusedAtDecode() {
        for (path in fixtureFiles("invalid")) {
            val def = defFor(path)!!
            val canonical = canonicalText(path)
            assertThrows<RuntimeException>("invalid fixture ${path.name} decoded into a $def") {
                reserialize(def, canonical)
            }
        }
    }

    /**
     * A frame from another generation is refused before its fields are believed.
     *
     * The bound is the generation and nothing else, which is why this edits a fixture
     * that is otherwise valid rather than asserting on the invalid one alone: it has to
     * be the `protocol` field doing the refusing.
     */
    @Test
    fun aFrameFromAnotherGenerationIsRefused() {
        val canonical = fixtureText("valid", "request-handshake.json")
        assertEquals(BODY_CONTROL_PROTOCOL_VERSION, decodeBodyRequest(canonical).protocol)

        val nextGeneration = canonical.replace("\"protocol\":1", "\"protocol\":2")
        assertFalse(canonical == nextGeneration, "the fixture no longer states the generation to edit")
        assertThrows<IllegalArgumentException>("a frame from generation 2 decoded") {
            decodeBodyRequest(nextGeneration)
        }
    }

    /**
     * An id's bound is counted in code points, as the schema and the Node codec count it.
     *
     * `String.length` counts UTF-16 code units, so these five characters measure ten
     * there: measuring in units would refuse an id at half the documented length and
     * make this runtime disagree with the other about the one bound each states once.
     * No ASCII fixture can catch that, and the pattern refuses these characters anyway -
     * what is pinned is that the *count* is the one the schema means.
     */
    @Test
    fun anIdIsMeasuredInCodePointsAndNotInUtf16Units() {
        // U+1F642, written as its surrogate pair so the source stays plain ASCII.
        val astral = "\uD83D\uDE42".repeat(5)
        assertEquals(5, astral.codePointCount(0, astral.length))
        assertEquals(10, astral.length, "the point of the case is that the two counts differ")

        val longest = "r".repeat(MAX_ID_CHARS)
        val canonical = fixtureText("valid", "request-handshake.json")
        val atTheBound = canonical.replace("\"requestId\":\"req-1\"", "\"requestId\":\"$longest\"")
        assertFalse(canonical == atTheBound, "the fixture no longer states the requestId to edit")
        assertEquals(longest, decodeBodyRequest(atTheBound).requestId)

        val pastIt = canonical.replace("\"requestId\":\"req-1\"", "\"requestId\":\"${longest}x\"")
        assertThrows<IllegalArgumentException>("an id one character past the bound decoded") {
            decodeBodyRequest(pastIt)
        }
    }

    /**
     * A refusal can only carry a code from the closed set, which is what keeps an
     * exception string, a path, a machine name or a token off this wire.
     *
     * The invalid sweep already proves the two free-text fixtures are refused; this
     * states the property they are fixtures *of*, so a future runtime reading these
     * types cannot mistake the field for a message.
     */
    @Test
    fun aRefusalCarriesNoFreeText() {
        val canonical = fixtureText("valid", "error-unknown-operation.json")
        assertEquals(ErrorCode.UNKNOWN_OPERATION, decodeBodyError(canonical).error)

        for (text in listOf("Error: connect ECONNREFUSED 127.0.0.1:25565", "/Users/someone/loom", "host.local")) {
            val leak = canonical.replace("\"error\":\"unknownOperation\"", "\"error\":\"$text\"")
            assertFalse(canonical == leak, "the fixture no longer states the code to edit")
            assertThrows<SerializationException>("free text decoded into an ErrorCode") {
                decodeBodyError(leak)
            }
        }
    }

    /**
     * A refusal omits a requestId it never received, rather than carrying a blank one.
     *
     * The presence of the field is what says "this is about that request"; a blank or
     * null one would let a controller match a refusal to a request that does not exist.
     */
    @Test
    fun aRefusalWithNoReadableRequestIdOmitsTheField() {
        val canonical = fixtureText("valid", "error-malformed-frame.json")
        assertFalse(canonical.contains("requestId"), "the fixture is meant to carry no requestId")

        val decoded = decodeBodyError(canonical)
        assertEquals(null, decoded.requestId)
        assertEquals(canonical, encodeBodyError(decoded), "an absent requestId came back as a field")
    }

    /**
     * A member named twice is refused on the bytes, before anything parses them.
     *
     * This cannot be a fixture: a duplicate never reaches the JSON Schema data model, so
     * `invalidFixturesAreRejectedBySchema` - which asserts the schema refuses every file
     * under `invalid` - would fail on one. It is therefore a codec test on both sides of
     * the wire by design, and it is the codec rather than the parser that is pinned: the
     * unaltered frame decodes, and the same frame with one *known* member repeated with a
     * second *legal* value does not.
     *
     * The refusal must also quote neither value. Which of the two a parser would have
     * believed is exactly what is ambiguous, and a member name and a field value are both
     * peer data, so repeating either is how this protocol's error-output guarantee would
     * be lost.
     */
    @Test
    fun aMemberNamedTwiceIsRefusedOnTheBytes() {
        val canonical = fixtureText("valid", "request-handshake.json")
        assertEquals("agent-alpha", decodeBodyRequest(canonical).agentId)

        val once = "\"agentId\":\"agent-alpha\""
        val namedTwice = canonical.replace(once, "$once,\"agentId\":\"a\"")
        assertFalse(canonical == namedTwice, "the fixture no longer states the member to repeat")
        val refusal =
            assertThrows<IllegalArgumentException>("a frame naming agentId twice decoded") {
                decodeBodyRequest(namedTwice)
            }
        val said = refusal.message ?: ""
        assertFalse(said.contains("agentId"), "the refusal repeated the member name")
        assertFalse(said.contains("agent-alpha"), "the refusal repeated a value from the frame")
    }

    /**
     * An explicit null is refused, rather than read as the absent field it decodes to.
     *
     * `explicitNulls = false` is what keeps an absent [BodyError.requestId] out of the
     * frame on the way out, and it is also why `"requestId":null` arrives on the way in as
     * an *absent* field - so a refusal naming no request and a refusal naming a null one
     * decoded to the same value, and the schema's refusal of the second was a rule the
     * socket walked past. The fixture is pinned against the schema by the sweeps above;
     * this states the property, and that the same frame without the null still decodes.
     */
    @Test
    fun anExplicitNullIsNotAnAbsentField() {
        val canonical = fixtureText("valid", "error-unknown-operation.json")
        assertEquals("req-4", decodeBodyError(canonical).requestId)

        val nulled = canonical.replace("\"requestId\":\"req-4\"", "\"requestId\":null")
        assertFalse(canonical == nulled, "the fixture no longer states the requestId to null")
        assertThrows<IllegalArgumentException>("an explicit null decoded as an absent field") {
            decodeBodyError(nulled)
        }
    }

    /**
     * A count is bounded above by the largest integer both runtimes can hold.
     *
     * The other end of this wire is a Node process, so a `Long` this side would encode
     * happily is a number the Node codec cannot read back: bounding at what the JVM can
     * hold would make a frame legal to the contract and to one runtime and unreadable to
     * the other. The bound is restated here as a literal rather than read from the
     * constant alone, because the whole point is that both bindings state the same number.
     */
    @Test
    fun aCountIsBoundedAtWhatBothRuntimesCanHold() {
        assertEquals(9_007_199_254_740_991L, MAX_CONTROL_COUNT)
        assertEquals(MAX_CONTROL_COUNT, statusReport(MAX_CONTROL_COUNT, MAX_CONTROL_COUNT, 1).uptimeMs)

        assertThrows<IllegalArgumentException>("a count past what Node can hold was accepted") {
            statusReport(MAX_CONTROL_COUNT + 1, 0, 1)
        }
        assertThrows<IllegalArgumentException>("a count past what Node can hold was accepted") {
            statusReport(MAX_CONTROL_COUNT + 1, MAX_CONTROL_COUNT + 1, MAX_CONTROL_COUNT + 1)
        }
    }

    /**
     * A status report's three numbers have to be measurable together, not only one at a
     * time.
     *
     * Two of the ways they can be nonsense are relations rather than ranges: a process
     * starts in a state, so `stateMs` can never exceed `uptimeMs`, and answering the
     * status request is itself handling one, so a report of zero has miscounted its own
     * answer. 2020-12 cannot compare two properties, so the first is a codec rule on both
     * sides and this is the JVM half of it; equality must stay legal, since a process in
     * its first state has been there for its whole life.
     */
    @Test
    fun aStatusReportsThreeNumbersMustBeMeasurableTogether() {
        assertEquals(4210, statusReport(4210, 4210, 1).stateMs, "stateMs == uptimeMs is a legal report")

        assertThrows<IllegalArgumentException>("a state older than the process was accepted") {
            statusReport(4210, 4211, 2)
        }
        assertThrows<IllegalArgumentException>("a report that had not counted its own answer was accepted") {
            statusReport(4210, 1980, 0)
        }
    }

    /**
     * A frame cannot be built carrying an id a frame may not carry.
     *
     * The refusal is the contract's own [BodyRequest] `init`, reached by construction as
     * well as at decode, so a runtime that builds a frame in memory and writes it out
     * cannot put on the wire what its own decoder would refuse.
     *
     * What the bound actually rules out is a separator, whitespace, a quote, a newline or
     * free text - which is what keeps a local path, a stack trace or a token out of a
     * frame and out of a log. It is deliberately *not* "anything that resembles a
     * machine": a dotted, whitespace-free token is a legal id by design, since that is the
     * shape an ordinary agent name takes, and narrowing the pattern to refuse one would
     * refuse legitimate names.
     */
    @Test
    fun aFrameCannotBeBuiltWithAnIdAFrameMayNotCarry() {
        val illegal =
            listOf(
                "/tmp/secret",
                "/Users/alice/.aws/credentials\nTOKEN",
                "C:\\Users\\alice\\secrets.txt",
                "Error: connect ECONNREFUSED 127.0.0.1:25565",
                "has space",
                "",
            )
        for (id in illegal) {
            assertThrows<IllegalArgumentException>("a request was built with requestId <$id>") {
                BodyRequest.Status(BODY_CONTROL_PROTOCOL_VERSION, id, "agent-alpha")
            }
            assertThrows<IllegalArgumentException>("a request was built with agentId <$id>") {
                BodyRequest.Status(BODY_CONTROL_PROTOCOL_VERSION, "req-1", id)
            }
        }

        val dotted = "build-host-07.internal.example"
        assertEquals(
            dotted,
            BodyRequest.Status(BODY_CONTROL_PROTOCOL_VERSION, "req-1", dotted).agentId,
            "a dotted, whitespace-free token is a legal id by design",
        )
    }

    /** A [BodyResponse.StatusReport] that is otherwise canonical, for the count cases above. */
    private fun statusReport(
        uptimeMs: Long,
        stateMs: Long,
        requestsHandled: Long,
    ): BodyResponse.StatusReport =
        BodyResponse.StatusReport(
            protocol = BODY_CONTROL_PROTOCOL_VERSION,
            requestId = "req-2",
            agentId = "agent-alpha",
            state = LifecycleState.READY,
            uptimeMs = uptimeMs,
            stateMs = stateMs,
            requestsHandled = requestsHandled,
        )

    private fun fixtureText(
        subdir: String,
        name: String,
    ): String =
        canonicalText(
            fixtureRoot.resolve("fixtures").resolve("body-control").resolve(subdir).resolve(name),
        )

    private companion object {
        /** The schema's `maxLength` for an id, restated so the case above can reach the bound. */
        const val MAX_ID_CHARS = 64
    }
}
