---- MODULE TaskHistoryWriterStamp ----
(* Source: upsertCore asks writeTaskFile to persist a task.
   Sink: the locked merge in safeWriteJson sets the first owner.
   Failure: a stale peer stamps its writer on an existing record.
   Invariant: the first creation owns the record. Old rows stay unmarked.
   Expected: NoStamp loses the owner. CacheOnly can change it.
   Cost: two writers and one record.
   Findings: NoStamp loses ownership. CacheOnly permits a new stamp.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLES owner, first, oldRow

Writers == {"legacy", "kernel"}
vars == <<owner, first, oldRow>>

Init ==
    /\ oldRow \in BOOLEAN
    /\ owner = IF oldRow THEN "unmarked" ELSE "missing"
    /\ first = "none"

Write(writer) ==
    /\ first' = IF owner = "missing" THEN writer ELSE first
    /\ owner' =
        IF Mode = "CacheOnly" THEN writer
        ELSE IF owner = "missing" THEN
            IF Mode = "NoStamp" THEN "unmarked" ELSE writer
        ELSE owner
    /\ UNCHANGED oldRow

Next == \E writer \in Writers : Write(writer)
Spec == Init /\ [][Next]_vars

OwnerStable ==
    IF oldRow THEN owner = "unmarked"
    ELSE IF first = "none" THEN owner = "missing" ELSE owner = first
====
