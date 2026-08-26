package dev.loom.body

import org.junit.jupiter.api.Test
import java.util.UUID
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The flight policy, without a world.
 *
 * The engine half of running away is two calls and needs a live `Level`, so what is
 * pinned here is everything that decides *whether* a retreat is even askable: the
 * search box against the reach that will judge it, the mapping from a lost handle to a
 * stated refusal, and the speed that decides whether the gap actually opens.
 */
class RetreatTest {
    @Test
    fun `the furthest spot a retreat can propose is still inside the reach`() {
        // The retreat target is routed to through NavigationPolicy like any other, so a
        // search box whose corner sticks out past the reach would have Loom proposing
        // retreats its own bound then refuses - a body standing still while the record
        // says `rejected` about a target Loom itself chose, and only on the diagonals.
        assertTrue(
            retreatCornerBlocks() <= PATH_REQUEST_REACH_BLOCKS,
            "the retreat search corner (${retreatCornerBlocks()}) must fit the reach " +
                "($PATH_REQUEST_REACH_BLOCKS) or Loom refuses its own retreats",
        )
    }

    @Test
    fun `widening the search without widening the reach is caught here rather than in world`() {
        // The relationship is what matters, not today's numbers: this is the arithmetic a
        // future change to either search bound has to keep true.
        assertTrue(
            retreatCornerBlocks(horizontalBlocks = 8, verticalBlocks = 2) > PATH_REQUEST_REACH_BLOCKS,
            "a search box this wide cannot be routed to, and the test that says so is the point",
        )
    }

    @Test
    fun `a body runs faster than it walks and still short of a sprint`() {
        // Everything in VILLAGER_HUNTERS is slower than a villager, so the modifier is
        // what decides whether the gap opens; fleeing at a stroll would be caught.
        assertTrue(FLEE_SPEED_MODIFIER > WALK_SPEED_MODIFIER, "fleeing must be faster than walking")
        assertTrue(FLEE_SPEED_MODIFIER < 1.0, "fleeing is not a sprint")
    }

    @Test
    fun `a handle that still names a creature is no refusal at all`() {
        assertNull(refusalFor(RefResolution.Bound(UUID.randomUUID())))
    }

    @Test
    fun `a lost handle and a handle that was never issued are different refusals`() {
        // Two different facts about the run: one says Loom's own ref window has passed,
        // the other says the mind named something that was never there. A run that could
        // not tell them apart could not say why its agents failed to flee.
        assertEquals(RetreatRefusal.ThreatForgotten, refusalFor(RefResolution.Stale))
        assertEquals(RetreatRefusal.ThreatUnnamed, refusalFor(RefResolution.Unknown))
    }

    @Test
    fun `every refusal says why in words a record can carry`() {
        // Total over the sealed interface by construction: a variant added later has no
        // entry here and `describe` will not compile without one.
        val said =
            listOf(
                RetreatRefusal.ThreatForgotten,
                RetreatRefusal.ThreatUnnamed,
                RetreatRefusal.ThreatGone,
                RetreatRefusal.NoRetreat,
            ).map(::describe)

        assertEquals(said.size, said.distinct().size, "two refusals must never read the same")
        assertTrue(said.none { it.isBlank() }, "a refusal with nothing to say is a refusal nothing can count")
        assertTrue(
            describe(RetreatRefusal.NoRetreat).contains("$RETREAT_SEARCH_HORIZONTAL_BLOCKS"),
            "the bound that refused has to be in the words, or the record cannot be read against it",
        )
    }
}
