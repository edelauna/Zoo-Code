---- MODULE TaskHistoryResumeOwner ----
(* Source: createTaskWithHistoryItem and resumeOwnedTask call assertTaskOwnership.
   Sink: installing a history task, issuing a run, and removing it in cleanupFailedHistoryTask.
   Failure: ownership changes after history is loaded or before admission.
   Invariant: the ownership check at each boundary uses the disk owner.
   Expected: omitting either runtime check allows stale admission.
   Cost: one history item, two owners and two admission boundaries.
   Findings: weakened guards admit a foreign action; disabling cleanup leaves a rejected task installed.
   check.sh: 6 safe states; each of NoOpenGuard, NoRunGuard and NoCleanup fails.
   Scope: ordinary history admission. Already-open navigation and delegated return are tested separately.
   Review ratchet for #83: covered 0, added 2, gap 0. *)
CONSTANT Mode
VARIABLES owner, phase, foreignOpen, foreignRun, installed
vars == <<owner, phase, foreignOpen, foreignRun, installed>>
Init == /\ owner = "legacy" /\ phase = "history"
        /\ foreignOpen = FALSE /\ foreignRun = FALSE /\ installed = FALSE
Transfer == /\ phase \in {"history", "queued"} /\ owner = "legacy"
            /\ owner' = "kernel"
            /\ UNCHANGED <<phase, foreignOpen, foreignRun, installed>>
Open ==
    /\ phase = "history"
    /\ LET allowed == owner = "legacy" \/ Mode = "NoOpenGuard"
       IN /\ phase' = IF allowed THEN "queued" ELSE "rejected"
          /\ foreignOpen' = (allowed /\ owner = "kernel")
          /\ installed' = allowed
    /\ UNCHANGED <<owner, foreignRun>>
Run ==
    /\ phase = "queued"
    /\ LET allowed == owner = "legacy" \/ Mode = "NoRunGuard"
       IN /\ phase' = IF allowed THEN "running" ELSE "rejected"
          /\ foreignRun' = (allowed /\ owner = "kernel")
          /\ installed' = (allowed \/ Mode = "NoCleanup")
    /\ UNCHANGED <<owner, foreignOpen>>
Next == Transfer \/ Open \/ Run
Spec == Init /\ [][Next]_vars
OnlyOwnerOpens == ~foreignOpen
OnlyOwnerRuns == ~foreignRun
RejectedTaskRemoved == phase = "rejected" => ~installed
====
