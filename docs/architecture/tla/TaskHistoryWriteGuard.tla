---- MODULE TaskHistoryWriteGuard ----
(* Source: writeTaskFile and mergeHistoryDelta read the record under safeWriteJson.
   Sink: the write commits the result of the merge.
   Failure: the wrong engine writes, or a delta changes ownership.
   Invariant: only the current disk owner writes without changing owner.
   Expected: dropping the guard permits a foreign commit.
   Cost: two writers and six disk states, including a missing file.
   Findings: each weakened config violates an ownership invariant.
   Fork PR #76 review: a missing file still has a cached owner.
   Removing a rejected cache entry can permit a later retry.
   Review ratchet: covered 0, added 2, gap 0. *)
CONSTANT Mode
VARIABLES disk, cached, originalCache, writer, delta
Writers == {"legacy", "kernel"}
Markers == Writers \cup {"absent", "null", "unknown"}
vars == <<disk, cached, originalCache, writer, delta>>

Init ==
    /\ disk \in Markers \cup {"missing"}
    /\ cached \in Markers \cup {"missing"}
    /\ originalCache = cached
    /\ writer \in Writers
    /\ delta \in Markers \cup {"unchanged"}

Owner(marker) == IF marker = "absent" THEN "legacy" ELSE marker

CheckedOwner ==
    IF Mode = "Cache" THEN Owner(cached)
    ELSE IF Mode = "NullLegacy" /\ disk = "null" THEN "legacy"
    ELSE Owner(disk)

CanWrite ==
    IF disk = "missing" THEN
        IF cached = "missing" THEN delta \in {"unchanged", writer}
        ELSE Mode = "NoRecreateCheck" \/ Owner(cached) = writer
    ELSE
        /\ (Mode = "NoOwner" \/ CheckedOwner = writer)
        /\ (Mode = "ChangeOwner" \/ delta \in {"unchanged", disk})

EvictRejected ==
    /\ Mode = "EvictRejected"
    /\ disk = "missing" /\ cached # "missing" /\ ~CanWrite
    /\ cached' = "missing"
    /\ UNCHANGED <<disk, originalCache, writer, delta>>

Next == EvictRejected \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

OwnerProtected ==
    (disk # "missing" /\ CanWrite) =>
        /\ Owner(disk) = writer
        /\ delta \in {"unchanged", disk}

CachedOwnerProtected ==
    (disk = "missing" /\ originalCache # "missing" /\ CanWrite) => Owner(originalCache) = writer
====
