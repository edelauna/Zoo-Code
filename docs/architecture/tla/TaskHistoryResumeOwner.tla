---- MODULE TaskHistoryResumeOwner ----
(* Source: a provider opens a history item and admits a scheduled resume.
   Sink: installing the history task and issuing a run.
   Failure: ownership changes after history is loaded or before admission.
   Invariant: the ownership check at each boundary uses the disk owner.
   Expected: omitting either runtime check allows stale admission.
   Cost: one history item, two owners and two admission boundaries.
   Findings: weakened guards admit a foreign action; disabling cleanup leaves a rejected task installed.
   Review ratchet: covered 0, added 1, gap 0. *)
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
