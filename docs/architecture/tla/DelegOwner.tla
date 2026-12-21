---- MODULE DelegOwner ----
\* Source: delegation and a change to the build-time flip set (ADR-0007 decision 13).
\* Sink: creation of the child and legacy startup repair of the pair.
\* Failure: a child chooses its own engine, and reconciliation interferes or strands it.
\* Invariants: NoParentChildOverlap, NoForeignInterrupt, NotStranded.
\* Expected: the child inherits the parent's owner regardless of the flip set.
\* Cost: one parent, one child and two engines. When inheritance holds, this model
\* states the pair-write owner check but cannot reach a mixed-owner pair.
\* Findings: independent child routing permits foreign interruption and stranding.
\* check.sh: 8 safe states; Broken violates NoForeignInterrupt and Strand violates NotStranded.
\* Review ratchet for #82: covered 0, added 0, gap 0.
EXTENDS Naturals
CONSTANT BROKEN
VARIABLES flipRoute, owner, status, lRun, dRun, dAlive
vars == <<flipRoute, owner, status, lRun, dRun, dAlive>>
T == {"p", "c"}

Init == /\ flipRoute = "legacy"
        /\ owner = [t \in T |-> IF t = "p" THEN "legacy" ELSE "none"]
        /\ status = [t \in T |-> IF t = "p" THEN "active" ELSE "none"]
        /\ lRun = [t \in T |-> t = "p"] /\ dRun = [t \in T |-> FALSE] /\ dAlive = TRUE

ChangeFlipSet == /\ flipRoute' = IF flipRoute = "legacy" THEN "daemon" ELSE "legacy"
                 /\ UNCHANGED <<owner, status, lRun, dRun, dAlive>>

\* delegateParentAndOpenChild: parent -> delegated, child created by the engine for new tasks.
Delegate == lRun["p"] /\ status["c"] = "none"
    /\ LET e == IF BROKEN THEN flipRoute ELSE owner["p"] IN
       /\ owner' = [owner EXCEPT !["c"] = e]
       /\ status' = [status EXCEPT !["p"] = "delegated", !["c"] = "active"]
       /\ lRun' = [lRun EXCEPT !["p"] = FALSE, !["c"] = (e = "legacy")]
       /\ dRun' = [dRun EXCEPT !["c"] = (e = "daemon")]
    /\ UNCHANGED <<flipRoute, dAlive>>

\* Window activation: reconcile iterates parents; owner check on the iterated record.
\* Fixed: the pass writes both records only when this engine owns both.
LegacyReconcile == status["p"] = "delegated" /\ status["c"] = "active" /\ ~lRun["c"]
    /\ owner["p"] = "legacy" /\ (BROKEN \/ owner["c"] = "legacy")
    /\ status' = [status EXCEPT !["c"] = "interrupted", !["p"] = "active"]
    /\ UNCHANGED <<flipRoute, owner, lRun, dRun, dAlive>>

LegacyResumeParent == status["p"] = "active" /\ owner["p"] = "legacy" /\ ~lRun["p"]
    /\ lRun' = [lRun EXCEPT !["p"] = TRUE]
    /\ UNCHANGED <<flipRoute, owner, status, dRun, dAlive>>

\* Daemon run continues only if record still names the daemon (ADR decision 5, line 75).
DaemonStep == dAlive /\ dRun["c"] /\ owner["c"] = "daemon" /\ status["c"] = "active"
    /\ status' = [status EXCEPT !["c"] = "completed",
                    !["p"] = IF status["p"] = "delegated" THEN "active" ELSE status["p"]]
    /\ dRun' = [dRun EXCEPT !["c"] = FALSE]
    /\ UNCHANGED <<flipRoute, owner, lRun, dAlive>>

DaemonCrash == /\ dAlive /\ dAlive' = FALSE /\ dRun' = [t \in T |-> FALSE]
    /\ UNCHANGED <<flipRoute, owner, status, lRun>>

Next == ChangeFlipSet \/ Delegate \/ LegacyReconcile \/ LegacyResumeParent \/ DaemonStep \/ DaemonCrash
Spec == Init /\ [][Next]_vars

\* A parent never runs while its delegated child runs.
NoParentChildOverlap == ~(lRun["p"] /\ (dRun["c"] \/ lRun["c"]))
\* No engine marks interrupted a child whose owner still runs it.
NoForeignInterrupt == ~(dRun["c"] /\ status["c"] = "interrupted")
\* A child owned by a dead daemon with flipRoute=legacy is never stranded (reachability probe).
NotStranded == ~(flipRoute = "legacy" /\ ~dAlive /\ owner["c"] = "daemon" /\ status["c"] = "active")
====
