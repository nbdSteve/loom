package dev.loom.bodycontrol

import com.networknt.schema.InputFormat
import com.networknt.schema.JsonSchema
import com.networknt.schema.JsonSchemaFactory
import com.networknt.schema.SpecVersion
import dev.loom.contract.LoomJson
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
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
            "BodyRequest" -> LoomJson.encodeToString(LoomJson.decodeFromString<BodyRequest>(text))
            "BodyResponse" -> LoomJson.encodeToString(LoomJson.decodeFromString<BodyResponse>(text))
            else -> LoomJson.encodeToString(LoomJson.decodeFromString<BodyError>(text))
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
        assertEquals(
            BODY_CONTROL_PROTOCOL_VERSION,
            LoomJson.decodeFromString<BodyRequest>(canonical).protocol,
        )

        val nextGeneration = canonical.replace("\"protocol\":1", "\"protocol\":2")
        assertFalse(canonical == nextGeneration, "the fixture no longer states the generation to edit")
        assertThrows<IllegalArgumentException>("a frame from generation 2 decoded") {
            LoomJson.decodeFromString<BodyRequest>(nextGeneration)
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
        assertEquals(longest, LoomJson.decodeFromString<BodyRequest>(atTheBound).requestId)

        val pastIt = canonical.replace("\"requestId\":\"req-1\"", "\"requestId\":\"${longest}x\"")
        assertThrows<IllegalArgumentException>("an id one character past the bound decoded") {
            LoomJson.decodeFromString<BodyRequest>(pastIt)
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
        val decoded = LoomJson.decodeFromString<BodyError>(canonical)
        assertEquals(ErrorCode.UNKNOWN_OPERATION, decoded.error)

        for (text in listOf("Error: connect ECONNREFUSED 127.0.0.1:25565", "/Users/someone/loom", "host.local")) {
            val leak = canonical.replace("\"error\":\"unknownOperation\"", "\"error\":\"$text\"")
            assertFalse(canonical == leak, "the fixture no longer states the code to edit")
            assertThrows<SerializationException>("free text decoded into an ErrorCode") {
                LoomJson.decodeFromString<BodyError>(leak)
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

        val decoded = LoomJson.decodeFromString<BodyError>(canonical)
        assertEquals(null, decoded.requestId)
        assertEquals(canonical, LoomJson.encodeToString(decoded), "an absent requestId came back as a field")
    }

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
