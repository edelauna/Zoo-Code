---- MODULE TaskHistoryWriteGuard ----
(* Source: mergeHistoryDelta reads the disk record under safeWriteJson.
   Sink: the write commits the result of the merge.
   Failure: the wrong engine writes, or a delta changes ownership.
   Invariant: only the current disk owner writes without changing owner.
   Expected: dropping the guard permits a foreign commit.
   Cost: two writers and five disk marker values.
   Findings: all four weakened configs violate the owner invariant.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLES disk, cached, writer, delta
Writers == {"legacy", "kernel"}
Markers == Writers \cup {"absent", "null", "unknown"}
vars == <<disk, cached, writer, delta>>

Init ==
    /\ disk \in Markers
    /\ cached \in Markers
    /\ writer \in Writers
    /\ delta \in Markers \cup {"unchanged"}

Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

Owner(marker) == IF marker = "absent" THEN "legacy" ELSE marker

CheckedOwner ==
    IF Mode = "Cache" THEN Owner(cached)
    ELSE IF Mode = "NullLegacy" /\ disk = "null" THEN "legacy"
    ELSE Owner(disk)

CanWrite ==
    /\ (Mode = "NoOwner" \/ CheckedOwner = writer)
    /\ (Mode = "ChangeOwner" \/ delta \in {"unchanged", disk})

OwnerProtected ==
    CanWrite => /\ Owner(disk) = writer
                /\ delta \in {"unchanged", disk}
====
