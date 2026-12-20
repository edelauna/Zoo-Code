---- MODULE EngineOwner ----
(* Source: reconcileDelegationStateCore reads a persisted task owner.
   Sink: a legacy repair or takeover can interrupt the current task.
   Failure: a legacy repair interrupts a task still owned by a live kernel.
   Invariant: a task can run in one engine only.
   Expected: the old rule permits overlapping execution after resume.
   Cost: two daemon restarts and three generation values.
   Findings: fixed explores 59 states. Broken violates NoDualExecution.
   Phase 1 skips foreign records. Later takeover verifies daemon death.
   Review ratchet: covered 0, added 0, gap 0. *)
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES dAlive, dRun, worldActive, dGen, status, gen, legacy, owner, restarts

vars == <<dAlive, dRun, worldActive, dGen, status, gen, legacy, owner, restarts>>

Init == /\ dAlive = TRUE /\ dRun = "running" /\ worldActive = TRUE /\ dGen = 0
        /\ status = "active" /\ gen = 0 /\ legacy = "idle" /\ owner = "daemon" /\ restarts = 0

\* Legacy window activation: reconcileDelegationStateCore, or the rollback "mark interrupted".
\* It assumes a persisted active record has no live session.
LegacyMarkInterrupted ==
    /\ status = "active" /\ legacy = "idle"
    /\ (BROKEN \/ ~dAlive)
    /\ status' = "interrupted"
    /\ UNCHANGED <<dAlive, dRun, worldActive, dGen, gen, legacy, owner, restarts>>

\* User answers the resume_task ask. ADR-0003 increments the generation here.
\* Fixed: the window takes the daemon's single-instance lock while it CASes owner.
LegacyResume ==
    /\ status = "interrupted" /\ legacy = "idle"
    /\ (BROKEN \/ ~dAlive)
    /\ legacy' = "running" /\ gen' = (gen + 1) % 3 /\ owner' = "legacy"
    /\ UNCHANGED <<dAlive, dRun, worldActive, dGen, status, restarts>>

LegacyStop == legacy = "running" /\ legacy' = "idle"
    /\ UNCHANGED <<dAlive, dRun, worldActive, dGen, status, gen, owner, restarts>>

\* Workflow finishes: the completion write carries the ADR-0003 generation fence.
DaemonComplete ==
    /\ dAlive /\ dRun = "running"
    /\ status' = (IF gen = dGen /\ status # "completed" THEN "completed" ELSE status)
    /\ dRun' = "none" /\ worldActive' = FALSE
    /\ UNCHANGED <<dAlive, dGen, gen, legacy, owner, restarts>>

DaemonExit == dAlive /\ dAlive' = FALSE /\ dRun' = "none"
    /\ UNCHANGED <<worldActive, dGen, status, gen, legacy, owner, restarts>>

\* New daemon: the kernel replays active runs from the journal.
\* Fixed: recovery reads the record under its file lock and cancels a run it no longer owns.
DaemonStartRecover ==
    /\ ~dAlive /\ restarts < 2
    /\ dAlive' = TRUE /\ restarts' = restarts + 1
    /\ IF worldActive /\ (BROKEN \/ (owner = "daemon" /\ gen = dGen))
         THEN dRun' = "running" /\ worldActive' = TRUE
         ELSE dRun' = "none" /\ worldActive' = FALSE
    /\ UNCHANGED <<dGen, status, gen, legacy, owner>>

Next == LegacyMarkInterrupted \/ LegacyResume \/ LegacyStop \/ DaemonComplete \/ DaemonExit \/ DaemonStartRecover
Spec == Init /\ [][Next]_vars

\* Goal 1 / invariant 8: one engine executes the task at a time.
NoDualExecution == ~(dRun = "running" /\ legacy = "running")
====
