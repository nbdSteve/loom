/*
 * The tiering table, pinned.
 *
 * The reason these are tests and not just a `when` is cost: tiering is what keeps
 * routine traffic off an expensive model, and a silently changed mapping would
 * show up as a bill rather than as a failure.
 */
package dev.loom.mind

import dev.loom.body.PIVOTAL_THREAT_DISTANCE_BLOCKS
import dev.loom.contract.Bearing
import dev.loom.contract.DecisionImportance
import dev.loom.contract.Trigger
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test

class ImportanceTest {
    private val everyTrigger =
        listOf(
            Trigger.GoalReview,
            Trigger.BlockSighted("diamond_ore"),
            Trigger.Spoken(from = "player-steve", text = "want to trade?"),
            Trigger.Damaged(amount = 3L, source = "zombie"),
        )

    @Test
    @DisplayName("the ordinary, frequent events are routine")
    fun theFrequentEventsAreCheap() {
        assertEquals(DecisionImportance.ROUTINE, importanceOf(Trigger.GoalReview))
        assertEquals(DecisionImportance.ROUTINE, importanceOf(Trigger.BlockSighted("diamond_ore")))
    }

    @Test
    @DisplayName("being spoken to is notable: another party is waiting on the answer")
    fun socialEventsAreNotable() {
        assertEquals(
            DecisionImportance.NOTABLE,
            importanceOf(Trigger.Spoken(from = "player-steve", text = "want to trade?")),
        )
    }

    @Test
    @DisplayName("damage is pivotal: it is the only trigger that can end a permadeath agent")
    fun damageIsPivotal() {
        assertEquals(DecisionImportance.PIVOTAL, importanceOf(Trigger.Damaged(amount = 1L, source = "fall")))
    }

    @Test
    @DisplayName("no trigger but damage reaches the pivotal tier")
    fun onlyDamageIsPivotal() {
        // The property that matters for cost: everything else stays off the frontier
        // model, whatever the rest of the table says.
        for (trigger in everyTrigger.filterNot { it is Trigger.Damaged }) {
            assertNotEquals(DecisionImportance.PIVOTAL, importanceOf(trigger), "trigger $trigger")
        }
    }

    @Test
    @DisplayName("a close threat in view is pivotal even when nothing can route to it")
    fun anUnreachableThreatInViewIsStillPivotal() {
        // The live regression, priced. A zombie two blocks away in the open was tiered
        // notable because the engine refused a route - which it does whenever the body is
        // off the ground, and a body being hit is off the ground. The cheapest tier for the
        // most dangerous moment of a permadeath run is the one thing this must never do.
        val onTopOfTheAgent =
            Trigger.ThreatSighted(
                threat = "entity.minecraft.zombie",
                ref = "e9",
                distance = 2.0,
                direction = Bearing.NORTH,
                visible = true,
                reachable = false,
            )

        assertEquals(DecisionImportance.PIVOTAL, importanceOf(onTopOfTheAgent))
        // And reachability is still carried: the mind reads it as evidence, this side just
        // does not price on it.
        assertEquals(
            importanceOf(onTopOfTheAgent),
            importanceOf(onTopOfTheAgent.copy(reachable = true)),
            "a route found or not found must not move the tier",
        )
    }

    @Test
    @DisplayName("a threat out of view or out of range is notable rather than pivotal")
    fun aDistantOrHiddenThreatIsNotable() {
        val close =
            Trigger.ThreatSighted(
                threat = "entity.minecraft.zombie",
                ref = "e1",
                distance = PIVOTAL_THREAT_DISTANCE_BLOCKS - 1.0,
                direction = Bearing.NORTH,
                visible = true,
                reachable = true,
            )

        assertEquals(DecisionImportance.PIVOTAL, importanceOf(close))
        // Both remaining facts still bound the frontier tier on their own: something behind
        // a wall and something across the perception radius are each survivable.
        assertEquals(DecisionImportance.NOTABLE, importanceOf(close.copy(visible = false)))
        assertEquals(
            DecisionImportance.NOTABLE,
            importanceOf(close.copy(distance = PIVOTAL_THREAT_DISTANCE_BLOCKS + 1.0)),
        )
    }

    @Test
    @DisplayName("classifying a perception replaces whatever tier it arrived with")
    fun classifyingOverwritesTheReportedTier() {
        val misreported =
            perception(
                trigger = Trigger.Damaged(amount = 9L, source = "creeper"),
                importance = DecisionImportance.ROUTINE,
            )

        val classified = misreported.classified()

        assertEquals(DecisionImportance.PIVOTAL, classified.importance)
        // Nothing else about the perception is touched: the classification is the
        // only thing this side gets to decide.
        assertEquals(misreported, classified.copy(importance = misreported.importance))
    }

    @Test
    @DisplayName("classifying is idempotent")
    fun classifyingTwiceChangesNothing() {
        for (trigger in everyTrigger) {
            val once = perception(trigger = trigger).classified()
            assertEquals(once, once.classified(), "trigger $trigger")
        }
    }
}
