/*
 * The way into and out of the Loom body-control protocol's Kotlin bindings.
 *
 * The types in `BodyControl.kt` refuse every bound the schema states in their own
 * `init` blocks, so one of those types existing is a frame that is legal. What an
 * `init` cannot refuse are two facts discarded before a constructed value reaches it:
 *
 *  - **A member named twice.** JSON's data model has no room for a duplicate, so what a
 *    parser does with `{"agentId":"a","agentId":"b"}` is a property of the parser and
 *    not of the contract: one of the two values is believed, the other is dropped, and
 *    nothing says which. A controller and a body process reading the same bytes could
 *    therefore act on different agents, which is exactly the ambiguity a correlated
 *    lifecycle protocol exists to remove. [decodeBodyRequest] and its siblings scan the
 *    raw line for one before they parse it, the way `body/src/protocol.js` does. The
 *    scanner itself is `DuplicateMembers.kt`, which knows nothing of this protocol.
 *  - **An explicit null.** It survives the JSON parse, but `explicitNulls = false` -
 *    which lets an absent `requestId` stay absent on the way out - maps
 *    `"requestId":null` to an *absent* field during binding decode. A refusal naming
 *    no request and one naming null would therefore construct the same value, even
 *    though the schema refuses the second because no property here is nullable.
 *  - **The protocol generation.** Polymorphic dispatch reads `op`, and the null walk
 *    reads every generation-specific field, so the parsed top-level `protocol` is
 *    validated before either one can interpret a later generation.
 *
 * So nothing in Loom may call `decodeFromString` on a body-control type directly. The
 * three functions below are the way in, and they check the bytes before the parse and
 * the envelope and tree before the decode; the three beside them are the way out.
 *
 * The Json configuration is stated here rather than taken from `dev.loom.contract`'s
 * canonical `LoomJson`, whose three settings it copies exactly. That is not
 * duplication for its own sake: `BodyControlBoundaryTest` pins that this package
 * depends on nothing else in Loom, so this wire can be reasoned about - and one day
 * lifted out - on its own. The two configurations have to agree, and the shared
 * fixtures round-tripping byte-for-byte on both sides of this wire are what say so.
 */
package dev.loom.bodycontrol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * The canonical Json configuration for the body-control wire.
 *
 * `encodeDefaults = false` is what keeps an omitted field omitted, `explicitNulls =
 * false` keeps an absent [BodyError.requestId] out of the frame rather than writing it
 * as a null the schema forbids, and `ignoreUnknownKeys = false` is what refuses the
 * extra data the contract does not admit. Identical to the perception/decision wire's
 * `LoomJson` by design and by fixture, deliberately not by import.
 */
private val BodyControlJson: Json =
    Json {
        encodeDefaults = false
        explicitNulls = false
        ignoreUnknownKeys = false
    }

/** Said when a frame names one of its members twice; carries nothing from the frame. */
private const val NAMED_TWICE = "a body-control frame names one member twice"

/** Said when a frame carries an explicit null; carries nothing from the frame. */
private const val EXPLICIT_NULL = "a body-control frame carries a null, which no field on this wire admits"

/** Decodes one request frame, or throws. */
fun decodeBodyRequest(line: String): BodyRequest =
    BodyControlJson.decodeFromJsonElement(BodyRequest.serializer(), checkedFrame(line))

/** Decodes one response frame, or throws. */
fun decodeBodyResponse(line: String): BodyResponse =
    BodyControlJson.decodeFromJsonElement(BodyResponse.serializer(), checkedFrame(line))

/** Decodes one refusal frame, or throws. */
fun decodeBodyError(line: String): BodyError =
    BodyControlJson.decodeFromJsonElement(BodyError.serializer(), checkedFrame(line))

/** Encodes one request frame. */
fun encodeBodyRequest(frame: BodyRequest): String = BodyControlJson.encodeToString(BodyRequest.serializer(), frame)

/** Encodes one response frame. */
fun encodeBodyResponse(frame: BodyResponse): String = BodyControlJson.encodeToString(BodyResponse.serializer(), frame)

/** Encodes one refusal frame. */
fun encodeBodyError(frame: BodyError): String = BodyControlJson.encodeToString(BodyError.serializer(), frame)

/**
 * The frame's parse tree, once the raw duplicate and pre-binding checks are complete.
 *
 * Order is load-bearing: the duplicate scan reads the bytes, so it has to run before
 * anything parses them; the protocol check reads only the parsed envelope, so it runs
 * before subtype dispatch or the null walk; and the null walk reads the tree, so it has
 * to run before anything decodes it. No refusal repeats a byte of the frame - a member
 * name and a field value are both peer data, and a refusal that quoted either would be
 * the one place this protocol's stated error-output guarantee could be lost.
 */
private fun checkedFrame(line: String): JsonElement {
    require(!namesAMemberTwice(line)) { NAMED_TWICE }
    val frame = BodyControlJson.parseToJsonElement(line)
    if (frame is JsonObject) {
        requireProtocolGeneration(integralIntOrNull(frame["protocol"] as? JsonPrimitive))
    }
    require(!carriesANull(frame)) { EXPLICIT_NULL }
    return frame
}

/**
 * Whether anything in the frame is an explicit null.
 *
 * No property in this contract is nullable, so a null anywhere is a frame the schema
 * refuses; the walk is written over the whole tree rather than over the one field that
 * has been seen to carry one, so a property added later inherits the refusal.
 */
private fun carriesANull(element: JsonElement): Boolean =
    when (element) {
        is JsonNull -> true
        is JsonObject -> element.values.any { carriesANull(it) }
        is JsonArray -> element.any { carriesANull(it) }
        else -> false
    }
