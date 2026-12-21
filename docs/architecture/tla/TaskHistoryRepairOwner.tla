---- MODULE TaskHistoryRepairOwner ----
(* Source: applyDelegationRepairIntent after preflight or replay.
   Sink: the locked child and parent writes and the intent disposition.
   Failure: a stale repair overwrites a task whose owner changed.
   Invariants: foreign writes are forbidden; parent follows child.
   Cost: one durable intent, two owners and one committed prefix.
   Findings: dropping either write guard admits a foreign write.
   If the parent becomes foreign after the child commit, the child stays interrupted.
   A quarantined intent is retained for diagnosis and is excluded from replay.
   Review ratchet: covered 1, added 4, gap 0. *)
CONSTANT Mode
VARIABLES parentOwned, childOwned, phase, childRepaired, parentRepaired, foreignWrite
vars == <<parentOwned, childOwned, phase, childRepaired, parentRepaired, foreignWrite>>
Init == /\ parentOwned = TRUE /\ childOwned = TRUE
        /\ phase \in {"child", "parent"}
        /\ childRepaired = (phase = "parent")
        /\ parentRepaired = FALSE /\ foreignWrite = FALSE
TransferParent ==
    /\ phase \in {"child", "parent"} /\ parentOwned
    /\ parentOwned' = FALSE
    /\ UNCHANGED <<childOwned, phase, childRepaired, parentRepaired, foreignWrite>>
TransferChild ==
    /\ phase \in {"child", "parent"} /\ childOwned
    /\ childOwned' = FALSE
    /\ UNCHANGED <<parentOwned, phase, childRepaired, parentRepaired, foreignWrite>>
ApplyChild ==
    /\ phase = "child"
    /\ childRepaired' = (childOwned \/ Mode = "NoChildGuard")
    /\ phase' = IF childRepaired' THEN "parent" ELSE "quarantined"
    /\ foreignWrite' = (childRepaired' /\ ~childOwned)
    /\ UNCHANGED <<parentOwned, childOwned, parentRepaired>>
ApplyParent ==
    /\ phase = "parent"
    /\ parentRepaired' = (parentOwned \/ Mode = "NoParentGuard")
    /\ phase' = IF parentRepaired' THEN "completed" ELSE "quarantined"
    /\ foreignWrite' = (foreignWrite \/ (parentRepaired' /\ ~parentOwned))
    /\ UNCHANGED <<parentOwned, childOwned, childRepaired>>
Next == TransferParent \/ TransferChild \/ ApplyChild \/ ApplyParent
Spec == Init /\ [][Next]_vars
NoForeignWrite == ~foreignWrite
PreservePrefix == parentRepaired => childRepaired
====
