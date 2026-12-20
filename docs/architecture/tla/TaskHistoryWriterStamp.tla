---- MODULE TaskHistoryWriterStamp ----
(* Source: upsertCore asks writeTaskFile to persist a task.
   Sink: the locked merge in safeWriteJson sets the first owner.
   Failure: a stale peer stamps its writer on an existing record.
   Invariant: the first creation owns the record. Old rows stay unmarked.
   Expected: NoStamp loses the owner. Restamp can change it.
   Cost: two writers and one record.
   Findings: NoStamp loses ownership. Restamp permits a new stamp. Strict preserves the owner.
   Fork PR #75 review: ExplicitDelta can replace the existing owner.
   Cache recovery and provider wiring are checked by integration tests.
   Review ratchet: covered 0, added 1, gap 2. *)
CONSTANT Mode
VARIABLES owner, first, oldRow

Writers == {"legacy", "kernel"}
vars == <<owner, first, oldRow>>

Init ==
    /\ oldRow \in BOOLEAN
    /\ owner = IF oldRow THEN "unmarked" ELSE "missing"
    /\ first = "none"

Write(writer, marker) ==
    /\ first' = IF owner = "missing" THEN
                     IF marker = "omitted" THEN writer ELSE marker
                 ELSE first
    /\ owner' =
        IF Mode = "Restamp" THEN writer
        ELSE IF owner = "missing" THEN
            IF marker # "omitted" THEN marker
            ELSE IF Mode = "NoStamp" THEN "unmarked" ELSE writer
        ELSE IF Mode = "ExplicitDelta" /\ marker # "omitted" THEN marker
        ELSE owner
    /\ UNCHANGED oldRow

Next == \E writer \in Writers, marker \in Writers \cup {"omitted"} : Write(writer, marker)
Spec == Init /\ [][Next]_vars

OwnerStable ==
    IF oldRow THEN owner = "unmarked"
    ELSE IF first = "none" THEN owner = "missing" ELSE owner = first
====
