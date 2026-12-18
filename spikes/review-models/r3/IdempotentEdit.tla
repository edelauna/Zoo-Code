---- MODULE IdempotentEdit ----
\* One hash-checked file edit across a crash (ADR-0007 decision 4, idempotent class).
\* MODE = "fixed": "after" hash means already applied, "before" hash means apply, anything else is a conflict.
\* MODE = "noAfterCheck": the "after" hash is treated as a conflict.
\* MODE = "noBeforeCheck": the edit overwrites the file without a hash check.
EXTENDS Naturals
CONSTANT MODE
VARIABLES file, external, clobbered, applied, outcome, phase, alive, crashes

vars == <<file, external, clobbered, applied, outcome, phase, alive, crashes>>

Init == /\ file = "before" /\ external = FALSE /\ clobbered = FALSE /\ applied = 0
        /\ outcome = "none" /\ phase = "idle" /\ alive = TRUE /\ crashes = 0

\* The user or another tool changes the file before the edit applies.
ExternalChange == /\ file = "before" /\ ~external /\ outcome = "none" /\ phase = "idle"
                  /\ file' = "other" /\ external' = TRUE
                  /\ UNCHANGED <<clobbered, applied, outcome, phase, alive, crashes>>

Apply == /\ alive /\ phase = "idle" /\ outcome = "none"
         /\ IF MODE = "noBeforeCheck"
               THEN /\ clobbered' = (file = "other") /\ file' = "after" /\ applied' = applied + 1
                    /\ phase' = "applied" /\ UNCHANGED outcome
            ELSE IF file = "before"
               THEN /\ file' = "after" /\ applied' = applied + 1 /\ phase' = "applied"
                    /\ UNCHANGED <<clobbered, outcome>>
            ELSE IF file = "after" /\ MODE = "fixed"
               THEN /\ outcome' = "done" /\ UNCHANGED <<file, clobbered, applied, phase>>
            ELSE /\ outcome' = "conflict" /\ UNCHANGED <<file, clobbered, applied, phase>>
         /\ UNCHANGED <<external, alive, crashes>>

RecordResult == /\ alive /\ phase = "applied" /\ outcome' = "done" /\ phase' = "idle"
                /\ UNCHANGED <<file, external, clobbered, applied, alive, crashes>>

\* A crash between the file write and the result entry. Recovery runs the step again.
Crash == /\ alive /\ crashes < 2 /\ alive' = FALSE /\ phase' = "idle" /\ crashes' = crashes + 1
         /\ UNCHANGED <<file, external, clobbered, applied, outcome>>
Recover == ~alive /\ alive' = TRUE /\ UNCHANGED <<file, external, clobbered, applied, outcome, phase, crashes>>

Next == ExternalChange \/ Apply \/ RecordResult \/ Crash \/ Recover
Spec == Init /\ [][Next]_vars

AppliedOnce == applied <= 1
NoClobber == ~clobbered
NoFalseConflict == outcome = "conflict" => external
====
