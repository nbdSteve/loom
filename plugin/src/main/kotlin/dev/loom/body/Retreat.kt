/*
 * Loom's whole policy on running away: how far to look for somewhere to go, how fast
 * to go there, and what it means when there is nowhere.
 *
 * The engine half is two calls - a random-position search and the ordinary navigator -
 * and lives in `dev.loom.body.nms.BodyNavigation`. Everything that can be decided
 * without a world is decided here, for the same reason `Navigation.kt` exists: a
 * retreat that only a running server can explain is a retreat nothing can pin.
 *
 * Fleeing is routing, so it goes through `NavigationPolicy` like any other route and
 * inherits every bound it applies - the reach, the per-tick search budget, the node
 * budget, the water and hazard prices, and the rule that any refusal stops the route
 * the body was already walking. Nothing here re-implements or widens one.
 */
package dev.loom.body

import kotlin.math.sqrt

/**
 * How fast a body walks away from a threat, as a multiplier on its movement speed.
 *
 * Faster than [WALK_SPEED_MODIFIER] and still short of the 1.0 that reads as a sprint:
 * a body that fled at its strolling pace would be caught by everything in
 * [VILLAGER_HUNTERS] - a zombie's own speed is 0.23 against a villager's 0.5, and the
 * modifier is what decides whether the gap actually opens. It is a named constant rather
 * than a literal at the call site because it is the one number that says how seriously
 * Loom takes a threat, and a survival run comparing predation deaths across settings has
 * to be able to state it.
 */
const val FLEE_SPEED_MODIFIER: Double = 0.8

/**
 * How far to either side the retreat search looks for somewhere to stand, in blocks.
 *
 * Not chosen freely: the search picks a spot near the body and away from the threat, and
 * that spot is then routed to through [NavigationPolicy], which refuses anything beyond
 * [PATH_REQUEST_REACH_BLOCKS]. So the *far corner* of the box searched has to sit inside
 * the reach, or Loom would spend searches proposing retreats its own bound then refuses -
 * a body standing still while the log said `rejected` about a target Loom itself chose.
 * [retreatCornerBlocks] is that arithmetic and `RetreatTest` pins it against the reach.
 */
const val RETREAT_SEARCH_HORIZONTAL_BLOCKS: Int = 5

/**
 * How far up or down the retreat search looks, in blocks.
 *
 * Small on purpose. It is the vertical slack the ground search is allowed for finding a
 * standable spot, not an instruction to climb: height counts in full against the reach
 * (see [blocksApart]), so every block of it is a block of horizontal distance given up,
 * and a body that fled upward on a cliff face would be spending its retreat on going
 * nowhere.
 */
const val RETREAT_SEARCH_VERTICAL_BLOCKS: Int = 2

/**
 * The distance to the furthest spot a retreat search can propose, in blocks.
 *
 * The corner of the box: horizontal in both axes at once, plus the vertical slack. Stated
 * as a function so the relationship to [PATH_REQUEST_REACH_BLOCKS] is a test rather than a
 * comment - widening either search bound without widening the reach would otherwise turn
 * every retreat into an out-of-range refusal, and only in the diagonal cases.
 */
fun retreatCornerBlocks(
    horizontalBlocks: Int = RETREAT_SEARCH_HORIZONTAL_BLOCKS,
    verticalBlocks: Int = RETREAT_SEARCH_VERTICAL_BLOCKS,
): Double {
    require(horizontalBlocks > 0) { "horizontalBlocks must be positive, was $horizontalBlocks" }
    require(verticalBlocks >= 0) { "verticalBlocks must not be negative, was $verticalBlocks" }
    val horizontal = horizontalBlocks.toDouble()
    val vertical = verticalBlocks.toDouble()
    return sqrt(horizontal * horizontal * 2 + vertical * vertical)
}

/**
 * Why a body was not sent running from something.
 *
 * Each variant is a distinct fact about *what went wrong*, and they are kept apart
 * because they need different answers from whoever reads the run back: a threat the body
 * could no longer name is a bound of Loom's own ref window, a threat that has gone is the
 * world moving faster than the mind, and nowhere to run to is the ground. Collapsing them
 * into one "could not flee" would leave a run unable to say whether its agents died
 * because they were cornered or because their decisions arrived too late to act on.
 *
 * Every one of them leaves the body standing: [NavigationPolicy.route] drops a route on
 * any outcome that is not an acceptance, and the refusals reached before it ever gets
 * there stop the body themselves.
 */
sealed interface RetreatRefusal {
    /** The handle is from a request this agent no longer holds bindings for. */
    data object ThreatForgotten : RetreatRefusal

    /** The request is remembered and never issued that handle. */
    data object ThreatUnnamed : RetreatRefusal

    /**
     * The handle named a creature that is not here to run from.
     *
     * Dead, despawned, or in another world - one refusal rather than three, because from
     * the body's point of view they are the same fact and none of them is knowable from
     * the handle. A body must not be sent fleeing a threat that is not in its world: the
     * retreat is computed as a direction *away from a position*, and a position in another
     * dimension is a number with no meaning here.
     */
    data object ThreatGone : RetreatRefusal

    /** The ground offered nowhere to retreat to within the search bounds. */
    data object NoRetreat : RetreatRefusal
}

/**
 * Which refusal a [resolution] amounts to, or `null` if the handle still names a creature.
 *
 * Total over [RefResolution] with no default branch: a resolution added later must be
 * given its own refusal before it can compile, because a new one silently falling through
 * to "the threat is gone" would report the world moving when in fact Loom had lost track.
 */
fun refusalFor(resolution: RefResolution): RetreatRefusal? =
    when (resolution) {
        is RefResolution.Bound -> null
        RefResolution.Stale -> RetreatRefusal.ThreatForgotten
        RefResolution.Unknown -> RetreatRefusal.ThreatUnnamed
    }

/** Says why a body did not run, in the words the log carries. */
fun describe(refusal: RetreatRefusal): String =
    when (refusal) {
        RetreatRefusal.ThreatForgotten -> "the threat was named by a request this agent no longer holds"
        RetreatRefusal.ThreatUnnamed -> "that request never named such a threat"
        RetreatRefusal.ThreatGone -> "the threat is no longer in this body's world"
        RetreatRefusal.NoRetreat ->
            "nowhere to retreat to within " +
                "$RETREAT_SEARCH_HORIZONTAL_BLOCKS blocks either side and $RETREAT_SEARCH_VERTICAL_BLOCKS up or down"
    }
