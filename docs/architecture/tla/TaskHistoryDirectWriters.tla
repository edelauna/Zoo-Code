---- MODULE TaskHistoryDirectWriters ----
(* Source: setAutoTitleIfAbsent and clearPendingActionIfMatching.
   Sink: their locked safeWriteJson merge callbacks.
   Failure: a foreign write changes a task's title or pending action.
   Invariant: only the current owner changes an existing record.
   Expected: removing the locked guard admits a foreign write.
   Cost: two engines, two operation kinds and one write attempt.
   Title checks the first observation. Settlement goes directly to the locked check.
   Migration preserves existing records and is covered by separate tests.
   Findings: both negative modes let a foreign writer mutate the record.
   Review ratchet: covered 0, added 1, gap 0. *)
CONSTANT Mode
VARIABLES owner, observed, writer, op, decided, committed
Engines == {"legacy", "kernel"}
vars == <<owner, observed, writer, op, decided, committed>>
Init == /\ owner \in Engines /\ observed = owner
        /\ writer \in Engines /\ op \in {"title", "settle"}
        /\ decided = FALSE /\ committed = FALSE
Transfer ==
    /\ ~decided /\ owner = observed
    /\ owner' \in Engines \ {owner}
    /\ UNCHANGED <<observed, writer, op, decided, committed>>
TryCommit ==
    /\ ~decided
    /\ (op = "settle" \/ observed = writer)
    /\ committed' = (IF Mode = "NoGuard" THEN TRUE
                      ELSE IF Mode = "CacheOnly" THEN observed = writer
                      ELSE owner = writer)
    /\ decided' = TRUE
    /\ UNCHANGED <<owner, observed, writer, op>>
Next == Transfer \/ TryCommit
Spec == Init /\ [][Next]_vars
OwnerProtected == committed => owner = writer
====
