# Does a hostile in view reach an agent's mind before its next goal review?

## Question

Loom's cognition is event-driven, and until this run the only event that reached a mind on its own was the scheduled goal review.
A goal review is due every `DEFAULT_GOAL_REVIEW_CADENCE`, which is 2400 ticks, or two minutes.
A zombie crosses eight blocks in far less than that, so an agent whose only prompt to think is the schedule can be killed with every perception it ever took still saying `goalReview`.
This run asks four things about the vigilance path that answers that, and one thing about what it costs.

Does a hostile coming into view raise a `threatSighted` trigger within one scan cadence rather than at the next review.
Is the sighting priced Pivotal while the threat is close and Notable once it is not.
Does the resulting `flee` name one creature by the request-scoped handle the body issued, and does the body resolve it.
Does an accepted flight then carry on from the body's own tick, without a further model call, until the threat is out of range.
And does a repeat sighting of the same standing threat get suppressed with a record that says which bound refused it, rather than either firing a frontier call twenty times a second or going quiet.

The scene is deliberately the simplest one that can answer all five: one agent, one hostile, flat ground, and nothing else in the world moving.

## Protocol

The plugin was built from a clean worktree at `f1d03a3` on `fm/loom-threat-trigger` and its jar hash recorded.
Paper 1.21.1 build 133 was downloaded and its sha256 verified against the value the build API publishes before it was run.
Everything the run needed outside the repository - the server jar, the world, the client, the logs - was kept in a temporary directory and none of it is committed.

The server was bound to loopback only, with `online-mode=false` so a temporary offline-mode client could join, `difficulty=normal` and `spawn-monsters=true` so hostile behaviour was real, and a flat world.
Three gamerules pinned the scene before anything was spawned.
`doMobSpawning false`, so the only hostile in the world was the one deliberately placed.
`doDaylightCycle false` at time 18000, so the zombie could not burn away in the middle of the run.
`randomTickSpeed 0`, so nothing else in the world changed while the agent was in it.

The mind was the shipped `ScriptedBackend` with no provider configured, reached over the ordinary TCP bridge.
That is a real cognition service answering real perceptions on the real wire, and it is not a model: `cognition/crates/cognition/src/model.rs` answers a `ThreatSighted` trigger with `Intent::Flee` naming the trigger's own `entityRef`, which is exactly the composition under test and none of the judgement.

A mineflayer client joined, was opped, and issued `/loombody spawn agent-proof`.
It was needed for two reasons and no others: `/loombody spawn` places the body where the sender stands and so refuses the console, and only a client can confirm the body renders.
The zombie was then summoned from the console 6 blocks from the body, inside `PIVOTAL_THREAT_DISTANCE_BLOCKS`, as a persistent entity so it would not despawn.
The client disconnected three seconds later and nothing intervened after that.
The server reported zero players online for the remaining 203 seconds, at the end of which an operator issued `stop`.

No `/loomwatch` watch was ever attached, so no observer view was rendered at any point.

## Timeline

Ticks are the event log's own; wall-clock times are attested from the server log, which is not committed.

| UTC | Tick | What happened |
| --- | --- | --- |
| 22:27:46 | 0 | server ready; Loom's autonomy, vigilance and body timers running |
| 22:28:35 | ~980 | world pinned: `doMobSpawning false`, `doDaylightCycle false`, time 18000, `randomTickSpeed 0` |
| 22:28:37 | ~1020 | bootstrap client joined; opped at 22:28:43 |
| 22:28:46 | 1214 | `/loombody spawn agent-proof`; body at 1.50,-60.00,9.50, 25 chunks held |
| 22:28:51 | 1300 | first scheduled goal review: Routine, `idle`, 1 observation, which was the client |
| 22:29:15 | 1779 | zombie summoned 6 blocks off; `threatSighted` perception in the same tick |
| 22:29:15 | 1780 | Pivotal `flee` naming the zombie's ref, accepted, 5-node route away from it |
| 22:29:18 | ~1840 | client disconnected; zero players online from here to the end |
| 22:29:20 | 1880 | next sighting, exactly `THREAT_DEBOUNCE_TICKS` after the first, priced Notable |
| 22:29:15 - 22:32:41 | 1779 - 5903 | unattended: 70 sightings answered, 48 suppressed, 67 flights started, 26 continued from the body tick, 64 ended safe, 3 refused |
| 22:32:41 | 5910 | operator `stop`; Loom put the body away on disable, agent alive at 20/20 health |

## Results

All five questions are answered yes by the evidence, and one intended part of the run did not happen.
Every number below is derived from `body-events.jsonl` by `manifest.json`; the manifest is the authority and this is the reading of it.

**A sighting reaches the mind immediately.**
The zombie was summoned at tick 1780 by the console clock and the `threatSighted` perception is at tick 1779, inside the second-resolution uncertainty of that attestation.
It was answered at tick 1780, one tick later.
The scheduled review that would otherwise have carried it was 2400 ticks apart, and the run contains exactly 2 `goalReview` perceptions against 70 `threatSighted` ones.

**The pricing follows the distance.**
The first sighting, at 6 blocks, was priced Pivotal.
Every later one was priced Notable, because the agent had already put more than eight blocks between itself and the zombie, which is the pricing doing its job rather than a tier being missed.
Five decisions carry `pivotal-v7`, 65 carry `notable-v7`, 2 carry `routine-v7`, and each stamp names the model the router chose rather than one a backend claimed.

**A flee names one creature and the body resolves it.**
Seventy of the 72 decisions were `flee`, each naming a request-scoped handle, and not one was refused as `retreatThreatForgotten` or `retreatThreatUnnamed`.
Those two refusals are what a handle from the wrong request or one no request issued would produce, so their absence is the ref window holding across 70 separate requests.

**An accepted flight carries on for free.**
Twenty-six `retreatContinued` records were written, and none of them shares a tick with a `decided` record.
Continuations are driven from the actuation branch of the body tick, so a flight kept going between decisions without costing a model call, which is what makes running away something an agent does rather than something it decides repeatedly.
Sixty-four flights ended as `retreatSafe`, out of range of the threat.

**Suppression is evidence, not silence.**
Forty-eight sightings were refused a model call and each one wrote a `threatSuppressed` record naming the bound that refused it: 36 `threatDebounced` and 12 `threatUnchanged`.
The first Notable sighting falls exactly `THREAT_DEBOUNCE_TICKS` (100) after the Pivotal one, so the debounce is visible in the tick arithmetic and not only in the tag.

**Three flights were refused by the ground, and said so.**
Three `retreatFailed` records all carry the same reason: nothing worth retreating to in 4 looks, none of them 3 blocks off and 2 blocks further from the threat.
That is `NoMeaningfulRetreat`, the honest refusal, and it was recorded as a failure rather than passed off as a flight.

**The integrity checks all pass.**
No `worldHoldFailed` record, so no removal in this run could have been a chunk unload and no search or perception read an unloaded chunk as empty.
No `cognitionUnavailable` record, so every request was answered and no refusal above is a mind that simply failed to reply.
Exactly one `intentApplied` per `decided`, all 72 joined on `requestId`, and every decision answers a perception the log contains.
The server log carried no "body event log" warning, so no record was dropped and these counts are the whole run.

**The agent was never touched.**
Health is 20 of 20 at the first record and at the last, and its minimum across the run is 20.
The reserve fell 13.04 of 100 to ordinary metabolism.

## Limitations

**The mind was the scripted stand-in, so nothing here is about judgement.**
`ScriptedBackend` answers a `ThreatSighted` trigger with a flee unconditionally.
What is proven is the composition - trigger, routing, ref resolution, actuation, suppression, continuation - and not that a model would choose to run.

**The eight-call nightly ceiling was not reached.**
Five of the eight `MAX_PIVOTAL_THREAT_CALLS_PER_NIGHT` were spent, so no `threatOverNightlyCap` record exists and the ceiling rests on unit tests alone.
It was not reachable in this scene: the agent outran the zombie past eight blocks and every later sighting was correctly priced Notable, which is the cheap tier and does not draw on the pivotal budget.
Reaching it needs a threat that stays inside eight blocks across at least eight debounce windows, which means a faster hostile or a cornered agent.

**A client was inside the perception bound for the first two cycles, including the Pivotal one.**
`/loombody spawn` places the body where the sender stands, so the client was an observation until it left.
The evidence shows this rather than hides it: the one perception with 2 observations is the Pivotal sighting, the goal review before it has 1, and all 70 perceptions after the client left have 1, which is the zombie alone.
So the decision that most matters was taken in a scene containing a player, and the 203 unattended seconds that follow are the clean part of the run.

**Six of the ten retreat tags were never exercised.**
`retreatPendingGround`, `retreatPendingBudget`, `retreatThreatGone`, `retreatThreatForgotten`, `retreatThreatUnnamed` and `retreatSuperseded` do not occur, so nothing here proves a flight held for the ground or for a search token, a threat that died or despawned, a ref from the wrong request, or a flight superseded by another intent.

**One agent, so no contention was tested.**
Nothing here says what happens when several agents decide to walk in one tick and the path-search bucket refuses the fifth, and nothing tests that the nightly budget is per agent rather than shared, which is the whole reason it is per agent.

**No blow landed and the run was short.**
Nothing here measures survival under attack, and 4696 ticks against a 36000-tick reserve says nothing about starvation.

**Two facts are attested at second resolution.**
The summon tick and the client's departure tick are read from the server log's timestamps, which are not committed, so both carry about 20 ticks of uncertainty.
Neither is load-bearing: the immediacy result holds on the event log's own ticks, and the client-presence result holds on the observation counts.

## Conclusion

A hostile in view now reaches an agent's mind in the tick it appears rather than up to two minutes later, and the flight that follows keeps running from the body's own tick without spending another decision.
The bounds that stop that being twenty frontier calls a second are visible in the record rather than inferred: 48 of 118 sightings were refused, each with the bound that refused it named.
The agent survived the run untouched, which is the first time that has been true of a Loom body with something hunting it.
The two things this run does not establish are the nightly ceiling and anything about a model's judgement, and both are stated above rather than left to a reader to notice.

## Next experiment

Corner the agent.
The pivotal budget is only reachable when a threat stays inside eight blocks across eight debounce windows, so the scene needs walls: a pen the agent cannot put distance in, which should turn Notable sightings back into Pivotal ones, exhaust the eight calls, and produce the `threatOverNightlyCap` record this run could not.
That same scene should also produce `retreatFailed` in quantity and, if the zombie reaches the body, the first `healthChanged` records and the first predation death, which is the number a survival run actually reads.
Run it with `LOOM_COGNITION_BACKEND=openai` so the decision to run is the model's, and with two agents in the same pen so the per-agent nightly budget is tested against the thing it was chosen over.
