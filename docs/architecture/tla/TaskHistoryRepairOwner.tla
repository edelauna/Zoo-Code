---- MODULE TaskHistoryRepairOwner ----
(* Source: applyDelegationRepairIntent after repairActiveDelegation or startup replay.
   Sink: writeRepairRecord for child and parent, followed by intent removal or quarantine.
   Failure: a stale repair overwrites a task whose owner changed.
   Invariants: foreign writes are forbidden; parent follows child.
   Cost: one durable intent, two owners and one committed prefix.
   Findings: dropping either write guard admits a foreign write.
   Skipping the child write violates PreservePrefix. check.sh explores 14 safe states.
   If the parent becomes foreign after the child commit, the child stays interrupted.
   A quarantined intent is retained for diagnosis and is excluded from replay.
   Review ratchet for #78: covered 1, added 6, gap 0. *)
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
    /\ (phase = "parent" \/ (Mode = "SkipChild" /\ phase = "child"))
    /\ parentRepaired' = (parentOwned \/ Mode = "NoParentGuard")
    /\ phase' = IF parentRepaired' THEN "completed" ELSE "quarantined"
    /\ foreignWrite' = (foreignWrite \/ (parentRepaired' /\ ~parentOwned))
    /\ UNCHANGED <<parentOwned, childOwned, childRepaired>>
Next == TransferParent \/ TransferChild \/ ApplyChild \/ ApplyParent
Spec == Init /\ [][Next]_vars
NoForeignWrite == ~foreignWrite
PreservePrefix == parentRepaired => childRepaired
====
