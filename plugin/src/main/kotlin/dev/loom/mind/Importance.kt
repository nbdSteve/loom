/*
 * How important a decision is, decided by the body's side of the boundary.
 *
 * Importance is what drives model routing on the mind side, so classifying it
 * here - above the body port, below the bridge - is deliberate. It is the body
 * that knows what just happened to it; letting the mind decide its own tier would
 * make cost a function of the mind's judgement, and letting the adapter decide it
 * would tie the tiering to one body flavor.
 *
 * The classification is total over `Trigger` and has no default branch, so adding
 * a trigger to the contract will not compile until its tier has been chosen. That
 * is the intent: a new event silently defaulting to a tier is how routine traffic
 * ends up on an expensive model.
 */
package dev.loom.mind

import dev.loom.contract.DecisionImportance
import dev.loom.contract.Perception
import dev.loom.contract.Trigger

/**
 * The tier [Trigger] warrants.
 *
 * - A **goal review** is the scheduled, ordinary case and by far the most
 *   frequent, so it is routine. Its whole purpose is to be cheap enough to run
 *   often.
 * - A **sighting** is routine too: noticing a block is the most common thing that
 *   happens to a body, and reacting to one is a small, reversible choice.
 * - Being **spoken to** is notable: it is social, another party is waiting, and
 *   the answer becomes part of a relationship the agent has to keep consistent.
 * - **Damage** is pivotal. It is the only trigger that can end the agent, and
 *   Loom is permadeath: there is no second body, so this decision is worth the
 *   frontier model every time.
 * - A **threat sighting** is pivotal only when the threat can actually arrive: the
 *   body can see it, the engine found it a walkable route, and it is already inside
 *   [PIVOTAL_THREAT_DISTANCE_BLOCKS]. All three together are what make the next few
 *   seconds able to end the agent. Any other threat sighting is notable rather than
 *   routine - something that hunts this agent's kind is in view and that is never
 *   ordinary - but it is not yet the moment worth the frontier model, and tiering
 *   every distant or walled-off zombie as pivotal would spend a permadeath budget on
 *   a threat that cannot reach.
 */
fun importanceOf(trigger: Trigger): DecisionImportance =
    when (trigger) {
        is Trigger.GoalReview -> DecisionImportance.ROUTINE
        is Trigger.BlockSighted -> DecisionImportance.ROUTINE
        is Trigger.Spoken -> DecisionImportance.NOTABLE
        is Trigger.Damaged -> DecisionImportance.PIVOTAL
        is Trigger.ThreatSighted -> threatImportance(trigger)
    }

/**
 * How close a threat has to be before its sighting is worth the frontier model.
 *
 * Deliberately the same eight blocks a body may be *sent*, because that is the range
 * in which the agent's own options - retreat included - are still real: a threat
 * further off than the body can act over is news rather than a crisis. Named here
 * rather than written into the branch so the two facts stay tied together when
 * either moves.
 */
const val PIVOTAL_THREAT_DISTANCE_BLOCKS: Double = 8.0

/**
 * The tier one threat sighting warrants, given what the body already verified.
 *
 * Split out rather than inlined because the pivotal case is a conjunction of three
 * separately-measured facts, and a reader has to be able to see that all three are
 * required: a threat behind a wall, a threat with no route, and a threat across the
 * perception radius are each survivable.
 */
private fun threatImportance(sighting: Trigger.ThreatSighted): DecisionImportance =
    if (sighting.visible &&
        sighting.reachable &&
        sighting.distance <= PIVOTAL_THREAT_DISTANCE_BLOCKS
    ) {
        DecisionImportance.PIVOTAL
    } else {
        DecisionImportance.NOTABLE
    }

/**
 * The same perception, classified at the tier its trigger warrants.
 *
 * A body port captures what happened; it does not decide how much that matters.
 * This is applied on the way to the mind so the tier stamped on the resulting
 * decision's provenance is the one the event actually earned.
 */
fun Perception.classified(): Perception = copy(importance = importanceOf(trigger))
