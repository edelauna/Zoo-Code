---- MODULE IdleDrain ----
\* Daemon exit for idle shutdown or for a version handoff (ADR-0007 decisions 6 and 10, finding 6).
\* BROKEN = TRUE: the daemon may start a step while draining and may exit with a step running.
\* BROKEN = FALSE: draining stops new steps, and a running step either finishes or is journaled as
\* interrupted after a timeout. A hung daemon is killed, which counts as a crash.
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES alive, draining, step, bodyRuns, records, restarts

vars == <<alive, draining, step, bodyRuns, records, restarts>>

Init == alive = TRUE /\ draining = FALSE /\ step = "queued" /\ bodyRuns = 0 /\ records = 0 /\ restarts = 0

\* Both triggers start the same drain: idle with no clients, or a newer version asking to take over.
IdleTrigger == alive /\ ~draining /\ draining' = TRUE /\ UNCHANGED <<alive, step, bodyRuns, records, restarts>>
VersionTrigger == alive /\ ~draining /\ draining' = TRUE /\ UNCHANGED <<alive, step, bodyRuns, records, restarts>>

StepStart == /\ alive /\ step = "queued" /\ (BROKEN \/ ~draining)
             /\ step' = "running" /\ bodyRuns' = bodyRuns + 1
             /\ UNCHANGED <<alive, draining, records, restarts>>

StepDone == alive /\ step = "running" /\ step' = "done" /\ UNCHANGED <<alive, draining, bodyRuns, records, restarts>>

\* Drain timeout: the daemon journals the running step as interrupted before it exits.
DrainTimeout == /\ ~BROKEN /\ alive /\ draining /\ step = "running"
                /\ step' = "interrupted" /\ records' = records + 1
                /\ UNCHANGED <<alive, draining, bodyRuns, restarts>>

CleanExit == /\ alive /\ draining /\ (BROKEN \/ step # "running")
             /\ alive' = FALSE /\ UNCHANGED <<draining, step, bodyRuns, records, restarts>>

\* A crash, or a user kill of a hung daemon. Recovery finds the step's start entry with no result.
Crash == alive /\ alive' = FALSE /\ records' = records + (IF step = "running" THEN 1 ELSE 0)
         /\ UNCHANGED <<draining, step, bodyRuns, restarts>>

\* The next daemon (same or newer version) takes the lock. A cut or interrupted step can be queued again.
Restart == /\ ~alive /\ restarts < 3 /\ alive' = TRUE /\ draining' = FALSE /\ restarts' = restarts + 1
           /\ step' = IF step \in {"running", "interrupted"} THEN "queued" ELSE step
           /\ UNCHANGED <<bodyRuns, records>>

Next == IdleTrigger \/ VersionTrigger \/ StepStart \/ StepDone \/ DrainTimeout \/ CleanExit \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars

\* A step body runs again only if the journal records why: a crash or an interrupted entry.
NoRerunWithoutRecord == bodyRuns <= 1 + records
====
