---- MODULE TaskHistoryWriteGuard ----
(* Source: mergeHistoryDelta reads the disk record under safeWriteJson.
   Sink: the write commits the result of the merge.
   Failure: the wrong engine writes, or a delta changes ownership.
   Invariant: only the current disk owner writes without changing owner.
   Expected: dropping the guard permits a foreign commit.
   Cost: two writers and six disk states, including a missing file.
   Findings: each weakened config violates an ownership invariant.
   Fork PR #76 review: a missing file still has a cached owner.
   Review ratchet: covered 0, added 1, gap 0. *)
CONSTANT Mode
VARIABLES disk, cached, writer, delta
Writers == {"legacy", "kernel"}
Markers == Writers \cup {"absent", "null", "unknown"}
vars == <<disk, cached, writer, delta>>

Init ==
    /\ disk \in Markers \cup {"missing"}
    /\ cached \in Markers \cup {"missing"}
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
    IF disk = "missing" THEN
        Mode = "NoRecreateCheck" \/ cached = "missing" \/ Owner(cached) = writer
    ELSE
        /\ (Mode = "NoOwner" \/ CheckedOwner = writer)
        /\ (Mode = "ChangeOwner" \/ delta \in {"unchanged", disk})

OwnerProtected ==
    (disk # "missing" /\ CanWrite) =>
        /\ Owner(disk) = writer
        /\ delta \in {"unchanged", disk}

CachedOwnerProtected ==
    (disk = "missing" /\ cached # "missing" /\ CanWrite) => Owner(cached) = writer
====
