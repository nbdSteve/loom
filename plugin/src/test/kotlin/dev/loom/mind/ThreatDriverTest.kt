/*
 * The seam that lets something hunting an agent interrupt it, driven with no server.
 *
 * Four claims are asserted, and each of them is a thing an in-world run could not tell
 * apart from its opposite: a sighting reaches a mind in the same sweep it was seen in, a
 * suppressed scan wakes nobody, one scan takes exactly one perception, and the handle the
 * trigger names is one the mind was actually shown, under the request that minted it.
 *
 * The body double fails the test if the driver perceives, ticks, or touches a body at all:
 * the port looks and the coordinator submits, and a driver that re-perceived would be
 * sending the mind a name from a request that no longer holds it.
 */
package dev.loom.mind

import dev.loom.body.AgentId
import dev.loom.body.BodyLocation
import dev.loom.body.BodyPort
import dev.loom.body.BodySpawnResult
import dev.loom.body.IntentOutcome
import dev.loom.contract.Bearing
import dev.loom.contract.Decision
import dev.loom.contract.DecisionImportance
import dev.loom.contract.Intent
import dev.loom.contract.Observation
import dev.loom.contract.Perception
import dev.loom.contract.Trigger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.fail
import java.util.concurrent.CompletableFuture
import kotlin.time.Duration.Companion.seconds

/**
 * A body port whose scan answers with whatever a test hands it, and records the asking.
 *
 * [sightings] is keyed by agent so a population can be half in danger, which is the case
 * a single-agent fake would never reach: the driver must wake exactly the agents that
 * earned it and no others.
 */
private class WatchfulBodies(
    private val living: Set<AgentId>,
    private val sightings: Map<AgentId, Perception> = emptyMap(),
) : BodyPort {
    val scanned = mutableListOf<AgentId>()

    override fun spawn(
        agentId: AgentId,
        at: BodyLocation,
    ): BodySpawnResult = fail("the threat driver must not spawn bodies")

    override fun despawn(agentId: AgentId): Boolean = fail("the threat driver must not despawn bodies")

    override fun apply(
        agentId: AgentId,
        intent: Intent,
        requestId: String?,
    ): IntentOutcome = IntentOutcome.Accepted("applied $intent")

    override fun perceive(
        agentId: AgentId,
        trigger: Trigger,
    ): Perception? = fail("a sighting must be submitted as captured, never re-perceived under a second request")

    override fun senseThreat(agentId: AgentId): Perception? {
        scanned.add(agentId)
        return sightings[agentId]
    }

    override fun tick(tick: Long) = fail("the threat driver must never touch the per-tick path")

    override fun liveBodies(): Set<AgentId> = living
}

class ThreatDriverTest {
    private val ada = AgentId("agent-ada")
    private val bo = AgentId("agent-bo")
    private val main = FakeMainThread()
    private val asked = mutableListOf<Perception>()

    /** A driver over [bodies] whose mind answers every perception with a retreat. */
    private fun driverFor(bodies: BodyPort): ThreatDriver {
        val cognition =
            EmbodiedCognition(
                bodies,
                CognitionBridge(::answer),
                main,
                silentJournal(),
                onUnavailable = { _, e -> fail("unexpected: $e") },
            )
        return ThreatDriver(bodies, cognition)
    }

    private fun answer(perception: Perception): CompletableFuture<Decision> {
        asked.add(perception)
        return CompletableFuture.completedFuture(decisionFor(perception, Intent.Idle))
    }

    /**
     * A sighting as the port hands one over: a threat trigger naming a handle, and the
     * observation that handle was minted for, in one perception.
     */
    private fun sighting(
        agent: AgentId,
        requestId: String,
        handle: String = "e0",
    ): Perception =
        perception(
            requestId = requestId,
            agentId = agent.value,
            trigger =
                Trigger.ThreatSighted(
                    threat = "entity.minecraft.zombie",
                    ref = handle,
                    distance = 4.0,
                    direction = Bearing.NORTH,
                    visible = true,
                    reachable = true,
                ),
        ).copy(
            surroundings =
                listOf(
                    Observation(
                        what = "entity.minecraft.zombie",
                        distance = 4.0,
                        direction = Bearing.NORTH,
                        verticalOffset = 0.0,
                        visible = true,
                        ref = handle,
                    ),
                ),
        )

    @Test
    @DisplayName("a hostile coming into view reaches a mind in the sweep that saw it")
    fun aSightingReachesAMindAtOnce() {
        val bodies = WatchfulBodies(setOf(ada), mapOf(ada to sighting(ada, "req-threat")))

        driverFor(bodies).sweep()

        assertEquals(listOf(ada), bodies.scanned, "every living agent looks exactly once")
        val submitted = asked.single()
        assertEquals("e0", (submitted.trigger as Trigger.ThreatSighted).ref)
        // Priced as this side's call, not the body's: an interruption is not a review.
        assertEquals(DecisionImportance.PIVOTAL, submitted.importance)
    }

    @Test
    @DisplayName("a scan the threat rule suppressed wakes no mind at all")
    fun aSuppressedScanWakesNoMind() {
        val bodies = WatchfulBodies(setOf(ada, bo))

        driverFor(bodies).sweep()

        // The port has already recorded whatever its rule refused; a mind that was not
        // woken has decided nothing, so there is nothing here to record or to submit.
        assertEquals(setOf(ada, bo), bodies.scanned.toSet())
        assertTrue(asked.isEmpty(), "a suppressed sighting must cost no inference")
        assertEquals(0, main.pending, "and nothing may be queued for the body either")
    }

    @Test
    @DisplayName("only the agents that earned a sighting are woken")
    fun onlyTheAgentInDangerIsWoken() {
        val bodies = WatchfulBodies(setOf(ada, bo), mapOf(bo to sighting(bo, "req-bo")))

        driverFor(bodies).sweep()

        assertEquals(bo.value, asked.single().agentId)
    }

    @Test
    @DisplayName("one scan takes one perception, and the driver never captures a second")
    fun aScanCapturesExactlyOnce() {
        val bodies = WatchfulBodies(setOf(ada), mapOf(ada to sighting(ada, "req-threat")))

        driverFor(bodies).sweep()
        driverFor(bodies).sweep()

        // Two sweeps, two looks, two submissions - and `perceive` fails the fake outright,
        // so a second capture per scan could not reach this assertion at all.
        assertEquals(listOf(ada, ada), bodies.scanned)
        assertEquals(2, asked.size)
    }

    @Test
    @DisplayName("the handle the trigger names is one the same request showed the mind")
    fun theTriggerNamesSomethingTheMindWasShown() {
        val bodies = WatchfulBodies(setOf(ada), mapOf(ada to sighting(ada, "req-threat", handle = "e7")))

        driverFor(bodies).sweep()

        // The whole point of submitting the captured perception rather than a fresh one: a
        // ref means something only inside the request that minted it, so the trigger, the
        // observation and the request the mind answers under have to be the same three.
        val submitted = asked.single()
        val named = (submitted.trigger as Trigger.ThreatSighted).ref
        assertEquals("req-threat", submitted.requestId)
        assertEquals(
            listOf(named),
            submitted.surroundings.mapNotNull { it.ref },
            "a decision naming this handle back must resolve against this request",
        )
    }

    @Test
    @DisplayName("an agent with no living body is never scanned")
    fun anAgentWithNoBodyIsNeverScanned() {
        val bodies = WatchfulBodies(living = emptySet(), sightings = mapOf(ada to sighting(ada, "req-ghost")))

        driverFor(bodies).sweep()

        // Permadeath: a dead agent has no body to look with and will never have another.
        assertTrue(bodies.scanned.isEmpty())
        assertTrue(asked.isEmpty())
    }

    @Test
    @DisplayName("agents look often enough for a sighting to still be news")
    fun theScanCadenceIsShorterThanTheThingsItWatchesFor() {
        // Bounded, and bounded on the right side of both neighbours: rarer than the
        // debounce would make a sighting stale, and rarer than a review would make the
        // whole seam pointless.
        assertTrue(THREAT_SCAN_CADENCE > 0.seconds, "a cadence of zero would scan every tick")
        assertTrue(
            THREAT_SCAN_CADENCE < DEFAULT_GOAL_REVIEW_CADENCE,
            "a scan rarer than a goal review would never interrupt one",
        )
    }
}
