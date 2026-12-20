---- MODULE TaskHistoryPairOwners ----
(* Source: atomicUpdatePair starts a pair on two persisted records.
   Sink: writeTaskFile revalidates each owner before commit.
   Failure: an already foreign second record leaves a half update.
   Invariant: preflight rejects foreign pairs. A late rejection keeps only
   the first commit and requires reconciliation by the current owner.
   Expected: removal of either guard violates an invariant.
   Cost: one pair, one prospective owner change.
   Findings: each weakened config violates its guard invariant.
   Fork PR #77 review: a negative control checks cache publication.
   Review ratchet: covered 0, added 1, gap 0. *)
CONSTANT Mode
VARIABLES initialOwner, owner, phase, first, second, cacheFirst
vars == <<initialOwner, owner, phase, first, second, cacheFirst>>

Init ==
    /\ initialOwner \in {"legacy", "kernel"}
    /\ owner = initialOwner
    /\ phase = "idle"
    /\ first = FALSE /\ second = FALSE /\ cacheFirst = FALSE

Preflight ==
    /\ phase = "idle"
    /\ phase' = IF owner = "legacy" \/ Mode = "NoPreflight"
                 THEN "ready" ELSE "rejected"
    /\ UNCHANGED <<initialOwner, owner, first, second, cacheFirst>>

CommitFirst ==
    /\ phase = "ready"
    /\ phase' = "first-committed"
    /\ first' = TRUE
    /\ UNCHANGED <<initialOwner, owner, second, cacheFirst>>

PeerChange ==
    /\ phase = "first-committed" /\ owner = "legacy"
    /\ owner' = "kernel"
    /\ UNCHANGED <<initialOwner, phase, first, second, cacheFirst>>

SecondWrite ==
    /\ phase = "first-committed"
    /\ second' = (owner = "legacy" \/ Mode = "NoRevalidate")
    /\ phase' = IF second' THEN "done" ELSE "rejected"
    /\ cacheFirst' = (Mode # "NoCachePrefix")
    /\ UNCHANGED <<initialOwner, owner, first>>

Next == Preflight \/ CommitFirst \/ PeerChange \/ SecondWrite
Spec == Init /\ [][Next]_vars

PreflightProtected == initialOwner = "kernel" => ~first
SecondWriteProtected == second => owner = "legacy"
PrefixPublished == (first /\ phase = "rejected") => cacheFirst /\ ~second
====
