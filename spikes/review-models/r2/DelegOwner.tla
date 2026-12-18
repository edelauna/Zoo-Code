---- MODULE DelegOwner ----
\* Parent p delegates to child c. zoo.taskEngine picks the engine of a new task (brief:171).
\* Legacy reconcile (TaskHistoryStore.ts:498-505) writes the child and the parent in one pass.
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES setting, owner, status, lRun, dRun, dAlive
vars == <<setting, owner, status, lRun, dRun, dAlive>>
T == {"p", "c"}

Init == /\ setting = "legacy"
        /\ owner = [t \in T |-> IF t = "p" THEN "legacy" ELSE "none"]
        /\ status = [t \in T |-> IF t = "p" THEN "active" ELSE "none"]
        /\ lRun = [t \in T |-> t = "p"] /\ dRun = [t \in T |-> FALSE] /\ dAlive = TRUE

SwitchSetting == /\ setting' = IF setting = "legacy" THEN "daemon" ELSE "legacy"
                 /\ UNCHANGED <<owner, status, lRun, dRun, dAlive>>

\* delegateParentAndOpenChild: parent -> delegated, child created by the engine for new tasks.
Delegate == lRun["p"] /\ status["c"] = "none"
    /\ LET e == IF BROKEN THEN setting ELSE owner["p"] IN
       /\ owner' = [owner EXCEPT !["c"] = e]
       /\ status' = [status EXCEPT !["p"] = "delegated", !["c"] = "active"]
       /\ lRun' = [lRun EXCEPT !["p"] = FALSE, !["c"] = (e = "legacy")]
       /\ dRun' = [dRun EXCEPT !["c"] = (e = "daemon")]
    /\ UNCHANGED <<setting, dAlive>>

\* Window activation: reconcile iterates parents; owner check on the iterated record.
\* Fixed: the pass writes both records only when this engine owns both.
LegacyReconcile == status["p"] = "delegated" /\ status["c"] = "active" /\ ~lRun["c"]
    /\ owner["p"] = "legacy" /\ (BROKEN \/ owner["c"] = "legacy")
    /\ status' = [status EXCEPT !["c"] = "interrupted", !["p"] = "active"]
    /\ UNCHANGED <<setting, owner, lRun, dRun, dAlive>>

LegacyResumeParent == status["p"] = "active" /\ owner["p"] = "legacy" /\ ~lRun["p"]
    /\ lRun' = [lRun EXCEPT !["p"] = TRUE]
    /\ UNCHANGED <<setting, owner, status, dRun, dAlive>>

\* Daemon run continues only if record still names the daemon (ADR decision 5, line 75).
DaemonStep == dAlive /\ dRun["c"] /\ owner["c"] = "daemon" /\ status["c"] = "active"
    /\ status' = [status EXCEPT !["c"] = "completed",
                    !["p"] = IF status["p"] = "delegated" THEN "active" ELSE status["p"]]
    /\ dRun' = [dRun EXCEPT !["c"] = FALSE]
    /\ UNCHANGED <<setting, owner, lRun, dAlive>>

DaemonCrash == /\ dAlive /\ dAlive' = FALSE /\ dRun' = [t \in T |-> FALSE]
    /\ UNCHANGED <<setting, owner, status, lRun>>

Next == SwitchSetting \/ Delegate \/ LegacyReconcile \/ LegacyResumeParent \/ DaemonStep \/ DaemonCrash
Spec == Init /\ [][Next]_vars

\* A parent never runs while its delegated child runs.
NoParentChildOverlap == ~(lRun["p"] /\ (dRun["c"] \/ lRun["c"]))
\* No engine marks interrupted a child whose owner still runs it.
NoForeignInterrupt == ~(dRun["c"] /\ status["c"] = "interrupted")
\* A child owned by a dead daemon with setting=legacy is never stranded (reachability probe).
NotStranded == ~(setting = "legacy" /\ ~dAlive /\ owner["c"] = "daemon" /\ status["c"] = "active")
====
