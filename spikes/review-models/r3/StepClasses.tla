---- MODULE StepClasses ----
\* One at-most-once step (for example execute_command) across crashes (ADR-0007 decision 4, finding 5).
\* MODE = "fixed": a durable intent entry commits before the side effect.
\* MODE = "effectFirst": the side effect runs before the intent entry.
\* MODE = "relaxedIntent": the intent entry uses relaxed durability, so a power loss can drop it.
EXTENDS Naturals
CONSTANT MODE
VARIABLES alive, phase, intent, result, interrupted, effects, crashes

vars == <<alive, phase, intent, result, interrupted, effects, crashes>>

Init == /\ alive = TRUE /\ phase = "idle" /\ intent = FALSE /\ result = FALSE
        /\ interrupted = FALSE /\ effects = 0 /\ crashes = 0

Begin == /\ alive /\ phase = "idle" /\ ~intent /\ ~result /\ ~interrupted
         /\ phase' = IF MODE = "effectFirst" THEN "toEffect" ELSE "toIntent"
         /\ UNCHANGED <<alive, intent, result, interrupted, effects, crashes>>

WriteIntent == /\ alive /\ phase = "toIntent" /\ intent' = TRUE
               /\ phase' = IF MODE = "effectFirst" THEN "toResult" ELSE "toEffect"
               /\ UNCHANGED <<alive, result, interrupted, effects, crashes>>

Effect == /\ alive /\ phase = "toEffect" /\ effects' = effects + 1
          /\ phase' = IF MODE = "effectFirst" THEN "toIntent" ELSE "toResult"
          /\ UNCHANGED <<alive, intent, result, interrupted, crashes>>

WriteResult == /\ alive /\ phase = "toResult" /\ result' = TRUE /\ phase' = "done"
               /\ UNCHANGED <<alive, intent, interrupted, effects, crashes>>

\* A crash or power loss. A relaxed intent may be lost.
Crash == /\ alive /\ crashes < 2 /\ alive' = FALSE /\ crashes' = crashes + 1 /\ phase' = "idle"
         /\ \E keep \in BOOLEAN : intent' = IF MODE = "relaxedIntent" THEN intent /\ keep ELSE intent
         /\ UNCHANGED <<result, interrupted, effects>>

\* Recovery: an intent with no result becomes interrupted and never runs again.
Recover == /\ ~alive /\ alive' = TRUE
           /\ interrupted' = (intent /\ ~result)
           /\ UNCHANGED <<phase, intent, result, effects, crashes>>

Next == Begin \/ WriteIntent \/ Effect \/ WriteResult \/ Crash \/ Recover
Spec == Init /\ [][Next]_vars

AtMostOnce == effects <= 1
====
