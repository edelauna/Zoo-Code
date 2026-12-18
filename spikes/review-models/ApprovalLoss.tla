---- MODULE ApprovalLoss ----
\* dispatchAction for chat/toolCallConfirmed (daemon.mjs:239-243): action-log commit, then resumeHook.
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES dAlive, hook, uiConfirmed, inflight, crashes
vars == <<dAlive, hook, uiConfirmed, inflight, crashes>>

\* Hook registered (getConflict) and the approval request is announced.
Init == dAlive = TRUE /\ hook = "waiting" /\ uiConfirmed = FALSE /\ inflight = "none" /\ crashes = 0

\* User clicks approve in a window: the client can only click while the UI shows the call pending.
Click == dAlive /\ ~uiConfirmed /\ inflight = "none" /\ hook = "waiting"
      /\ inflight' = "received" /\ UNCHANGED <<dAlive, hook, uiConfirmed, crashes>>

\* BROKEN order: commit to actions.jsonl first. FIXED order: resumeHook first.
First == dAlive /\ inflight = "received"
      /\ (IF BROKEN THEN uiConfirmed' = TRUE /\ UNCHANGED hook
                   ELSE hook' = "resumed" /\ UNCHANGED uiConfirmed)
      /\ inflight' = "half" /\ UNCHANGED <<dAlive, crashes>>

Second == dAlive /\ inflight = "half"
      /\ (IF BROKEN THEN hook' = "resumed" /\ UNCHANGED uiConfirmed
                   ELSE uiConfirmed' = TRUE /\ UNCHANGED hook)
      /\ inflight' = "none" /\ UNCHANGED <<dAlive, crashes>>

\* Crash loses the in-memory dispatch. Hook and action log are durable.
Crash == dAlive /\ crashes < 2 /\ dAlive' = FALSE /\ inflight' = "none" /\ crashes' = crashes + 1
      /\ UNCHANGED <<hook, uiConfirmed>>

\* Restart: rebuildFromActionLog restores uiConfirmed; world restores the waiting hook.
Restart == ~dAlive /\ dAlive' = TRUE /\ UNCHANGED <<hook, uiConfirmed, inflight, crashes>>

Next == Click \/ First \/ Second \/ Crash \/ Restart
Spec == Init /\ [][Next]_vars

\* Invariant 3: an approval the UI shows as given reaches the hook (or is still in flight).
NoLostApproval == (dAlive /\ inflight = "none" /\ uiConfirmed) => hook = "resumed"
====
