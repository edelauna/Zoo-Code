---- MODULE IdleExit ----
\* Daemon idle shutdown (daemon.mjs:360-372) vs the world queue starting the next step.
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES alive, draining, step, bodyRuns, crashes

vars == <<alive, draining, step, bodyRuns, crashes>>

Init == alive = TRUE /\ draining = FALSE /\ step = "queued" /\ bodyRuns = 0 /\ crashes = 0

\* Interval tick: no clients, runningSteps = 0 (step only queued), idle elapsed.
IdleCheck == alive /\ ~draining /\ step # "running"
          /\ draining' = TRUE /\ UNCHANGED <<alive, step, bodyRuns, crashes>>

\* World queue delivers the step during `await mcp.closeAll()` / `world.close()`.
StepStart == alive /\ step = "queued" /\ (BROKEN \/ ~draining)
          /\ step' = "running" /\ bodyRuns' = bodyRuns + 1
          /\ UNCHANGED <<alive, draining, crashes>>

StepDone == alive /\ step = "running" /\ step' = "done"
          /\ UNCHANGED <<alive, draining, bodyRuns, crashes>>

\* process.exit(0): clean exit, no crash recorded. A running body is cut; no step_completed.
CleanExit == alive /\ draining /\ (BROKEN \/ step # "running")
          /\ alive' = FALSE
          /\ step' = (IF step = "running" THEN "queued" ELSE step)
          /\ UNCHANGED <<draining, bodyRuns, crashes>>

Crash == alive /\ alive' = FALSE /\ crashes' = crashes + 1
          /\ step' = (IF step = "running" THEN "queued" ELSE step)
          /\ UNCHANGED <<draining, bodyRuns>>

\* Next window starts a daemon; recoverActiveRuns re-queues the step.
Restart == ~alive /\ crashes + bodyRuns < 4 /\ alive' = TRUE /\ draining' = FALSE
          /\ UNCHANGED <<step, bodyRuns, crashes>>

Next == IdleCheck \/ StepStart \/ StepDone \/ CleanExit \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars

\* Invariant 2: a step body runs again only after a recorded crash.
NoRerunWithoutCrash == bodyRuns <= 1 + crashes
====
