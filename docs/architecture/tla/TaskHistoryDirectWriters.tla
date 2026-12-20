---- MODULE TaskHistoryDirectWriters ----
(* Source: setAutoTitleIfAbsent, clearPendingActionIfMatching, and migration.
   Sink: their locked safeWriteJson merge callbacks.
   Failure: a foreign write changes a task's title or pending action.
   Invariant: only the current owner changes an existing record.
   Expected: removing the locked guard admits a foreign write.
   Cost: two engines, two owner views, and three operation kinds.
   Findings: both negative modes let a foreign writer mutate the record.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLES owner, cached, writer, op
Engines == {"legacy", "kernel"}
vars == <<owner, cached, writer, op>>
Init == /\ owner \in Engines /\ cached \in Engines
        /\ writer \in Engines /\ op \in {"title", "settle", "migrate"}
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars
CanWrite ==
    IF op = "migrate" THEN FALSE
    ELSE IF Mode = "NoGuard" THEN TRUE
    ELSE IF Mode = "CacheOnly" THEN cached = writer
    ELSE owner = writer
OwnerProtected == CanWrite => owner = writer
====
