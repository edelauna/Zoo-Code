---- MODULE TaskHistoryResumeOwner ----
(* Source: a provider opens a history item and admits a scheduled resume.
   Sink: installing the history task and issuing a run.
   Failure: ownership changes after history is loaded or before admission.
   Invariant: the ownership check at each boundary uses the disk owner.
   Expected: omitting either runtime check allows stale admission.
   Cost: one history item, two owners and two admission boundaries.
   Findings: both negative configurations expose a stale-owner action.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLES owner, phase, foreignOpen, foreignRun
vars == <<owner, phase, foreignOpen, foreignRun>>
Init == /\ owner = "legacy" /\ phase = "history"
        /\ foreignOpen = FALSE /\ foreignRun = FALSE
Transfer == /\ phase \in {"history", "queued"} /\ owner = "legacy"
            /\ owner' = "kernel"
            /\ UNCHANGED <<phase, foreignOpen, foreignRun>>
Open ==
    /\ phase = "history"
    /\ LET allowed == owner = "legacy" \/ Mode = "NoOpenGuard"
       IN /\ phase' = IF allowed THEN "queued" ELSE "rejected"
          /\ foreignOpen' = (allowed /\ owner = "kernel")
    /\ UNCHANGED <<owner, foreignRun>>
Run ==
    /\ phase = "queued"
    /\ LET allowed == owner = "legacy" \/ Mode = "NoRunGuard"
       IN /\ phase' = IF allowed THEN "running" ELSE "rejected"
          /\ foreignRun' = (allowed /\ owner = "kernel")
    /\ UNCHANGED <<owner, foreignOpen>>
Next == Transfer \/ Open \/ Run
Spec == Init /\ [][Next]_vars
OnlyOwnerOpens == ~foreignOpen
OnlyOwnerRuns == ~foreignRun
====
