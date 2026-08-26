package dev.loom.body

import dev.loom.body.nms.BodyScene
import dev.loom.body.nms.threatsIn
import dev.loom.contract.Bearing
import dev.loom.contract.DayPhase
import dev.loom.contract.DecisionImportance
import dev.loom.contract.Observation
import dev.loom.contract.Perception
import dev.loom.contract.SelfState
import dev.loom.contract.Trigger
import dev.loom.contract.WorldState
import dev.loom.mind.DEFAULT_GOAL_REVIEW_CADENCE
import dev.loom.mind.importanceOf
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * When a hostile in view reaches a mind, and when a bound stops it.
 *
 * Every bound here is a decision taken on an agent's behalf in the moments that can end
 * it, so each one is pinned as behaviour rather than left to a call site: a threat that
 * never reached a mind and a threat a mind decided to ignore look identical in a world
 * and have to stay distinguishable in a record.
 *
 * The clock is a fake, so the cadence and the nightly reset are exercised in whole
 * ticks and whole days rather than by waiting.
 */
class ThreatWatchTest {
    private val ada = AgentId("ada")
    private val bo = AgentId("bo")

    /** Ticks and days, moved by hand. */
    private class FakeClock(
        var tick: Long = 0,
        var day: Long = 0,
    ) : ThreatClock {
        override fun tick(): Long = tick

        override fun dayOrdinal(): Long = day
    }

    /** Counts how often a route was actually searched for. */
    private class CountedReach(
        private val answer: Boolean = true,
    ) {
        var probes: Int = 0

        val probe: (ThreatCandidate) -> Boolean = {
            probes += 1
            answer
        }
    }

    private fun zombie(
        subject: UUID = UUID.randomUUID(),
        ref: String = "e0",
        distance: Double = 5.0,
        visible: Boolean = true,
    ) = ThreatCandidate(
        subject = subject,
        what = "entity.minecraft.zombie",
        ref = ref,
        distance = distance,
        direction = Bearing.NORTH,
        visible = visible,
    )

    @Test
    fun theFirstSightOfAHostileIsReportedAtOnce() {
        // The whole reason the seam exists: waiting for the scheduled review would meet
        // the zombie up to a whole cadence late, which under permadeath is a life.
        val clock = FakeClock(tick = 500)
        val watch = ThreatWatch(clock)

        val outcome = watch.consider(ada, listOf(zombie(ref = "e3", distance = 6.0)), { true })

        val sighted = assertNotNull(outcome.sighted, "a first sight must reach the mind")
        assertEquals("entity.minecraft.zombie", sighted.threat)
        assertEquals("e3", sighted.ref)
        assertEquals(6.0, sighted.distance)
        assertEquals(Bearing.NORTH, sighted.direction)
        assertTrue(sighted.visible)
        assertTrue(sighted.reachable)
        assertTrue(outcome.suppressed.isEmpty())
    }

    @Test
    fun theSameHostileSeenAgainImmediatelyIsDebouncedAndRecorded() {
        // Twenty model calls a second is what makes an event-driven trigger more
        // expensive than the cadence it replaces. The refusal is a record, not silence.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val seen = zombie(ref = "e1")
        watch.consider(ada, listOf(seen), { true })

        clock.tick += THREAT_DEBOUNCE_TICKS - 1
        val outcome = watch.consider(ada, listOf(seen), { true })

        assertNull(outcome.sighted)
        assertEquals(
            listOf(ThreatSuppression("entity.minecraft.zombie", "e1", ThreatSuppressionReason.DEBOUNCED)),
            outcome.suppressed,
        )
    }

    @Test
    fun aDebouncedSightingCostsNoPathSearch() {
        // The bound has to be cheaper than what it is bounding, or it is not a bound.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val reach = CountedReach()
        val seen = zombie()
        watch.consider(ada, listOf(seen), reach.probe)
        val afterFirst = reach.probes

        repeat(10) {
            clock.tick += 1
            watch.consider(ada, listOf(seen), reach.probe)
        }

        assertEquals(1, afterFirst, "the sighting that fired is worth one search")
        assertEquals(afterFirst, reach.probes, "a debounced sighting must search for nothing")
    }

    @Test
    fun aHostileStandingInTheSameStateIsNotReportedAgainOnTheCadence() {
        // The clock elapsed and the news did not. Its own reason, because a run whose
        // threat records are all `unchanged` is healthy and one full of `debounced` is
        // a run being crowded by something.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val seen = zombie(ref = "e1")
        watch.consider(ada, listOf(seen), { true })

        clock.tick += THREAT_DEBOUNCE_TICKS
        val outcome = watch.consider(ada, listOf(seen), { true })

        assertNull(outcome.sighted)
        assertEquals(
            listOf(ThreatSuppression("entity.minecraft.zombie", "e1", ThreatSuppressionReason.UNCHANGED)),
            outcome.suppressed,
        )
    }

    @Test
    fun aHostileSteppingIntoViewIsReportedInsideTheCadence() {
        // A zombie the body knew about and could not see, now in the open. What the
        // agent should do about it has changed, so the cadence does not apply.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject, visible = false)), { true })

        clock.tick += 1
        val outcome = watch.consider(ada, listOf(zombie(subject, visible = true)), { true })

        assertEquals(true, assertNotNull(outcome.sighted).visible)
    }

    @Test
    fun aHostileSteppingOutOfViewIsReportedInsideTheCadence() {
        // The opposite change and equally worth knowing: losing sight of something that
        // hunts you is not the same situation as never having seen it.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject, visible = true)), { true })

        clock.tick += 1
        val outcome = watch.consider(ada, listOf(zombie(subject, visible = false)), { true })

        assertEquals(false, assertNotNull(outcome.sighted).visible)
    }

    @Test
    fun aHostileCrossingInsideThePivotalDistanceIsReportedInsideTheCadence() {
        // The crossing is the moment the agent's own options stop being theoretical.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        val far = PIVOTAL_THREAT_DISTANCE_BLOCKS + 4.0
        watch.consider(ada, listOf(zombie(subject, distance = far)), { true })

        clock.tick += 1
        val inside = PIVOTAL_THREAT_DISTANCE_BLOCKS - 1.0
        val outcome = watch.consider(ada, listOf(zombie(subject, distance = inside)), { true })

        val sighted = assertNotNull(outcome.sighted)
        assertEquals(inside, sighted.distance)
        assertEquals(
            DecisionImportance.PIVOTAL,
            importanceOf(sighted),
            "a visible threat inside the threshold is what the frontier tier is for",
        )
    }

    @Test
    fun aHostileMovingWithinTheSameSideOfThePivotalDistanceWaitsForTheCadence() {
        // Approach on its own is not news: a zombie walking the length of the perception
        // radius would otherwise fire on every tick of the walk.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject, distance = 20.0)), { true })

        clock.tick += 1
        val outcome = watch.consider(ada, listOf(zombie(subject, distance = 12.0)), { true })

        assertNull(outcome.sighted)
        assertEquals(listOf(ThreatSuppressionReason.DEBOUNCED), outcome.suppressed.map { it.reason })
    }

    @Test
    fun aHostileThatHasBecomeReachableIsReportedOnTheCadence() {
        // The third meaningful change, and the one nothing can notice for free: a route
        // is a search. So it is caught where the search happens, which is the earliest
        // any bound honestly can - and it is a report rather than an `unchanged`.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        var walled = true
        watch.consider(ada, listOf(zombie(subject)), { !walled })

        clock.tick += THREAT_DEBOUNCE_TICKS
        walled = false
        val outcome = watch.consider(ada, listOf(zombie(subject)), { !walled })

        assertEquals(true, assertNotNull(outcome.sighted).reachable)
    }

    @Test
    fun aCloseVisibleThreatWithNoRouteIsStillPivotalAndStillPaidFor() {
        // The live regression, from the budget's side. The engine answers a perfectly
        // reachable target with no route whenever the body is off the ground, which is
        // exactly what a body being hit is - so an unreachable zombie two blocks away in
        // the open is the most dangerous moment an agent will have. It has to be tiered
        // pivotal *and* charged for: if this watch counted a different conjunction from the
        // one `importanceOf` prices, the nightly ceiling would stop bounding what Loom
        // actually spends.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val before = watch.pivotalCallsRemaining()

        val outcome = watch.consider(ada, listOf(zombie(distance = 2.0, visible = true)), { false })

        val sighted = assertNotNull(outcome.sighted)
        assertEquals(false, sighted.reachable, "the failed route is still carried, as evidence for the mind")
        assertEquals(DecisionImportance.PIVOTAL, importanceOf(sighted))
        assertEquals(before - 1, watch.pivotalCallsRemaining(), "and it is paid for out of the night's budget")
    }

    @Test
    fun aNightOfCloseUnreachableThreatsIsCappedLikeAnyOther() {
        // The other half of the same rule: pricing an unreachable close threat as pivotal
        // must not open a way past the ceiling either.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        repeat(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT) {
            clock.tick += 1
            watch.consider(ada, listOf(zombie(distance = 2.0)), { false })
        }

        clock.tick += 1
        val over = watch.consider(ada, listOf(zombie(distance = 2.0)), { false })

        assertEquals(0, watch.pivotalCallsRemaining())
        assertNull(over.sighted, "the ceiling holds whether or not the engine found a route")
        assertEquals(listOf(ThreatSuppressionReason.OVER_NIGHTLY_CAP), over.suppressed.map { it.reason })
    }

    @Test
    fun aNightPaysForExactlyEightPivotalSightings() {
        val clock = FakeClock()
        val watch = ThreatWatch(clock)

        val fired =
            (1..MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT).count {
                clock.tick += 1
                watch.consider(ada, listOf(zombie(distance = 4.0)), { true }).sighted != null
            }

        clock.tick += 1
        val ninth = watch.consider(ada, listOf(zombie(distance = 4.0)), { true })

        assertEquals(8, MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT, "the ceiling is eight, stated")
        assertEquals(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT, fired)
        assertNull(ninth.sighted, "the ninth pivotal sighting of a night is not paid for")
        assertEquals(
            listOf(ThreatSuppressionReason.OVER_NIGHTLY_CAP),
            ninth.suppressed.map { it.reason },
        )
    }

    @Test
    fun theNightlyCapDoesNotStopASightingThatIsNotPivotal() {
        // The ceiling bounds what the frontier tier costs, not what an agent may know.
        // A distant or walled-off hostile is notable and cheap, so it still reaches the
        // mind after the pivotal budget is spent.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        repeat(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT) {
            clock.tick += 1
            watch.consider(ada, listOf(zombie(distance = 4.0)), { true })
        }

        clock.tick += 1
        val far = PIVOTAL_THREAT_DISTANCE_BLOCKS + 6.0
        val outcome = watch.consider(ada, listOf(zombie(distance = far)), { true })

        val sighted = assertNotNull(outcome.sighted)
        assertEquals(DecisionImportance.NOTABLE, importanceOf(sighted))
    }

    @Test
    fun theNightlyCapIsSpentAcrossAgentsAndNotPerAgent() {
        // The budget is a fact about what Loom will spend, so a hundred agents meeting a
        // hundred zombies cost what one night costs.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        repeat(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT) {
            clock.tick += 1
            watch.consider(ada, listOf(zombie(distance = 4.0)), { true })
        }

        clock.tick += 1
        val outcome = watch.consider(bo, listOf(zombie(distance = 4.0)), { true })

        assertNull(outcome.sighted)
        assertEquals(listOf(ThreatSuppressionReason.OVER_NIGHTLY_CAP), outcome.suppressed.map { it.reason })
    }

    @Test
    fun theNightlyCapIsRestoredWhenTheWorldsDayTurnsOver() {
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        repeat(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT) {
            clock.tick += 1
            watch.consider(ada, listOf(zombie(distance = 4.0)), { true })
        }
        assertEquals(0, watch.pivotalCallsRemaining())

        clock.day += 1
        clock.tick += 1
        val outcome = watch.consider(ada, listOf(zombie(distance = 4.0)), { true })

        assertNotNull(outcome.sighted, "a new day restores the budget")
        assertEquals(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT - 1, watch.pivotalCallsRemaining())
    }

    @Test
    fun aWorldClockWoundBackwardsAlsoRestoresTheBudget() {
        // `/time set` and a dimension with its own day both move the ordinal without
        // increasing it. The reset is a boundary, so any change is one.
        val clock = FakeClock(day = 9)
        val watch = ThreatWatch(clock)
        repeat(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT) {
            clock.tick += 1
            watch.consider(ada, listOf(zombie(distance = 4.0)), { true })
        }

        clock.day = 3
        assertEquals(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT, watch.pivotalCallsRemaining())
    }

    @Test
    fun aHostileThatHasGoneIsForgottenAndIsANewSightIfItReturns() {
        // What is held has to be bounded by what is *there*, or a long-lived agent
        // accumulates a memory of every zombie it ever walked past.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject)), { true })

        clock.tick += 1
        watch.consider(ada, emptyList(), { true })
        clock.tick += 1
        val outcome = watch.consider(ada, listOf(zombie(subject)), { true })

        assertNotNull(outcome.sighted, "something that left and came back has re-entered the scene")
    }

    @Test
    fun anAgentThatHasEndedIsForgotten() {
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject)), { true })

        watch.forget(ada)
        val outcome = watch.consider(ada, listOf(zombie(subject)), { true })

        assertNotNull(outcome.sighted)
    }

    @Test
    fun oneAgentsThreatsAreNotAnothersHistory() {
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val subject = UUID.randomUUID()
        watch.consider(ada, listOf(zombie(subject)), { true })

        val outcome = watch.consider(bo, listOf(zombie(subject)), { true })

        assertNotNull(outcome.sighted, "bo has never been told about this zombie")
    }

    @Test
    fun onlyOneHostileIsReportedAtATimeAndTheNearestGoesFirst() {
        // A retreat answers one threat. The nearest is the one it is about, and the
        // perception bound has already ordered the list that way.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val outcome =
            watch.consider(
                ada,
                listOf(
                    zombie(ref = "e1", distance = 3.0),
                    zombie(ref = "e2", distance = 9.0),
                ),
                { true },
            )

        assertEquals("e1", assertNotNull(outcome.sighted).ref)
        assertTrue(outcome.suppressed.isEmpty(), "what was never examined was not suppressed")
    }

    @Test
    fun twoIdenticalHostilesAtTheSameDistanceStillNameOneExactly() {
        // The case a description could not settle and only a handle can. Two zombies of
        // the same kind the same distance off are indistinguishable in everything a mind
        // is told except the ref, so the sighting has to name the *candidate*, first in
        // the order the perception bound put them in, and the flee that answers it has to
        // reach that creature rather than whichever of the two the body finds first.
        val watch = ThreatWatch(FakeClock())
        val refs = EntityRefs()
        val nearer = UUID.randomUUID()
        val other = UUID.randomUUID()
        val requestId = "req-twins"
        val issued = refs.issue(ada, requestId, listOf(nearer, other))
        val scene =
            sceneOf(
                requestId,
                listOf(
                    observation("entity.minecraft.zombie", 4.0, issued[0].handle),
                    observation("entity.minecraft.zombie", 4.0, issued[1].handle),
                ),
            )

        val outcome = watch.consider(ada, threatsIn(ada, scene, refs), { true })

        val sighted = assertNotNull(outcome.sighted)
        assertEquals(issued[0].handle, sighted.ref, "ties keep the order the perception arrived in")
        assertEquals(
            RefResolution.Bound(nearer),
            refs.resolve(ada, requestId, sighted.ref),
            "the handle must resolve to that candidate's own creature, not to its twin",
        )
    }

    @Test
    fun somethingThatDoesNotHuntAVillagerIsNotAThreatAtAll() {
        // A cow in view is not a threat and must not consume a bound - not the cadence,
        // not the night's budget, and not a path search.
        val clock = FakeClock()
        val watch = ThreatWatch(clock)
        val reach = CountedReach()
        val cow =
            ThreatCandidate(
                subject = UUID.randomUUID(),
                what = "entity.minecraft.cow",
                ref = "e1",
                distance = 2.0,
                direction = Bearing.EAST,
                visible = true,
            )

        val outcome = watch.consider(ada, listOf(cow), reach.probe)

        assertNull(outcome.sighted)
        assertTrue(outcome.suppressed.isEmpty())
        assertEquals(0, reach.probes)
        assertEquals(MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT, watch.pivotalCallsRemaining())
    }

    @Test
    fun everyMappedVillagerHunterIsRecognised() {
        // Verified against Paper 1.21.1's own target goals. `zombie_villager` is the one
        // a list of classes gets wrong: it inherits Zombie's goals rather than declaring
        // its own.
        val expected =
            listOf(
                "zombie",
                "drowned",
                "zombie_villager",
                "evoker",
                "illusioner",
                "pillager",
                "vindicator",
                "ravager",
            )

        assertEquals(expected.size, VILLAGER_HUNTERS.size)
        expected.forEach { hunter ->
            assertTrue(huntsVillagers("entity.minecraft.$hunter"), "$hunter hunts villagers")
        }
        assertTrue(!huntsVillagers("entity.minecraft.creeper"), "a creeper does not hunt a villager")
        assertTrue(!huntsVillagers("entity.minecraft.villager"), "an agent is not its own threat")
    }

    @Test
    fun theCadenceIsFarShorterThanAScheduledReview() {
        // If it were not, the seam would be doing nothing: a threat folded into the
        // ordinary review is a threat the agent meets up to a cadence late.
        // A tick is 50ms, which is the one conversion between a cadence stated as a
        // duration and a debounce stated in the ticks the world actually advances in.
        val reviewTicks = DEFAULT_GOAL_REVIEW_CADENCE.inWholeMilliseconds / 50
        assertTrue(
            THREAT_DEBOUNCE_TICKS < reviewTicks,
            "a debounce of $THREAT_DEBOUNCE_TICKS ticks must beat a review at $reviewTicks",
        )
    }

    @Test
    fun thePivotalDistanceIsAsFarAsABodyMayBeSent() {
        // Derived rather than chosen: the threshold is meant to be the range in which
        // the agent's own options are real, and a body's options end at its reach.
        assertEquals(PATH_REQUEST_REACH_BLOCKS, PIVOTAL_THREAT_DISTANCE_BLOCKS)
    }

    @Test
    fun aBoundThatWouldReportNothingIsRefused() {
        val clock = FakeClock()

        assertTrue(runCatching { ThreatWatch(clock, debounceTicks = 0) }.isFailure)
        assertTrue(runCatching { ThreatWatch(clock, maxPivotalCallsPerNight = 0) }.isFailure)
    }

    @Test
    fun anApproachingHostileReachesTheMindThroughTheRefsThePerceptionIssued() {
        // The seam end to end, at the one place the two halves meet: a perception the
        // body would have sent, the handles it minted for it, and one trigger out. The
        // handle the trigger names has to be one the mind was actually given, or a
        // decision naming it back could not be resolved to a creature.
        val clock = FakeClock(tick = 42)
        val watch = ThreatWatch(clock)
        val refs = EntityRefs()
        val zombieSubject = UUID.randomUUID()
        val requestId = "req-approach"
        val issued = refs.issue(ada, requestId, listOf(zombieSubject, UUID.randomUUID()))
        val scene =
            sceneOf(
                requestId,
                listOf(
                    observation("entity.minecraft.zombie", 4.0, issued[0].handle),
                    observation("entity.minecraft.cow", 7.0, issued[1].handle),
                ),
            )

        val candidates = threatsIn(ada, scene, refs)
        val outcome = watch.consider(ada, candidates, { true })

        assertEquals(1, candidates.size, "only the hostile is a candidate")
        assertEquals(zombieSubject, candidates.single().subject)
        val sighted = assertNotNull(outcome.sighted)
        assertEquals(issued[0].handle, sighted.ref)
        assertEquals(
            RefResolution.Bound(zombieSubject),
            refs.resolve(ada, requestId, sighted.ref),
            "the handle the trigger carries must still name the creature it was minted for",
        )
    }

    @Test
    fun aHostileWhoseHandleNoLongerResolvesIsNotAThreatToActOn() {
        // Without a subject the watch cannot tell this hostile from the next one, and a
        // body fleeing a guess is worse than a body told nothing.
        val refs = EntityRefs()
        val scene =
            sceneOf(
                "req-stale",
                listOf(observation("entity.minecraft.pillager", 3.0, "e404")),
            )

        assertTrue(threatsIn(ada, scene, refs).isEmpty())
    }

    private fun observation(
        what: String,
        distance: Double,
        handle: String,
    ) = Observation(
        what = what,
        distance = distance,
        direction = Bearing.NORTH,
        verticalOffset = 0.0,
        visible = true,
        ref = handle,
    )

    /**
     * A scene as the body hands one to the threat rule: the request its refs were minted
     * under, and what it saw.
     *
     * A [BodyScene] rather than a [Perception] because that is what a sighting is found in.
     * The trigger arrives afterwards, out of the sighting itself, so there is no moment at
     * which a perception claims a goal review that never happened.
     */
    private fun sceneOf(
        requestId: String,
        surroundings: List<Observation>,
    ) = BodyScene(requestId, surroundings) { trigger -> perceptionOf(requestId, surroundings, trigger) }

    private fun perceptionOf(
        requestId: String,
        surroundings: List<Observation>,
        trigger: Trigger = Trigger.GoalReview,
    ) = Perception(
        requestId = requestId,
        agentId = ada.value,
        trigger = trigger,
        importance = DecisionImportance.ROUTINE,
        capturedTick = 42,
        selfState =
            SelfState(
                health = 1.0,
                energy = 1.0,
                position = listOf(0.0, 64.0, 0.0),
                inventorySummary = emptyList(),
                world =
                    WorldState(
                        dayPhase = DayPhase.NIGHT,
                        isDay = false,
                        ticksUntilNightfall = 12_000,
                    ),
            ),
        surroundings = surroundings,
        surroundingsOmitted = 0,
    )
}
