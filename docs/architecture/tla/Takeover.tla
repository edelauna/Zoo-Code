---- MODULE Takeover ----
\* Revert of a flip for one task: its kind leaves the build's flip set (ADR-0007 decisions 5 and 13).
\* TAKEOVER = "none": only a live kernel can hand the task over (stranding).
\* TAKEOVER = "nolock": legacy takes the task without proving the kernel is dead.
\* TAKEOVER = "lock": legacy takes the kernel lock first, which proves the kernel is dead.
\* Source: one task leaves the build's flip set; the kernel drains or crashes.
\* Sink: the record transfer and the new owner's execution.
\* Failure: legacy starts beside a live kernel or a reverted task stays stranded.
\* Invariants: NoDualExecution and NotStranded.
\* Expected: requiring the kernel lock permits takeover after a crash.
\* Cost: one task, two engines and one kernel lock.
\* Findings: no takeover strands work; takeover without the lock permits overlap.
\* check.sh: lock passes in 11 states; none violates NotStranded; nolock violates NoDualExecution.
\* TaskHistoryStore.transferOwner supplies the record update only. Phase 4 callers
\* must implement the drain or dead-owner proof assumed here.
\* Review ratchet: covered 0, added 2, gap 0.
CONSTANT TAKEOVER
VARIABLES flipped, kAlive, lock, owner, kRun, lRun

vars == <<flipped, kAlive, lock, owner, kRun, lRun>>

Init == /\ flipped = TRUE /\ kAlive = TRUE /\ lock = "kernel"
        /\ owner = "kernel" /\ kRun = TRUE /\ lRun = FALSE

Revert == flipped /\ flipped' = FALSE /\ UNCHANGED <<kAlive, lock, owner, kRun, lRun>>

\* A live kernel drains: it ends its run as interrupted and hands the task to legacy.
KernelDrain == /\ kAlive /\ ~flipped /\ owner = "kernel"
               /\ kRun' = FALSE /\ owner' = "legacy"
               /\ UNCHANGED <<flipped, kAlive, lock, lRun>>

\* The kernel stops a run as soon as the record no longer names it.
KernelNotice == kRun /\ owner # "kernel" /\ kRun' = FALSE /\ UNCHANGED <<flipped, kAlive, lock, owner, lRun>>

\* The OS releases the lock when the kernel process dies.
KernelCrash == kAlive /\ kAlive' = FALSE /\ kRun' = FALSE /\ lock' = "none" /\ UNCHANGED <<flipped, owner, lRun>>

\* A window starts a new kernel. It resumes only tasks it owns.
KernelStart == /\ ~kAlive /\ lock = "none" /\ flipped
               /\ kAlive' = TRUE /\ lock' = "kernel" /\ kRun' = (owner = "kernel")
               /\ UNCHANGED <<flipped, owner, lRun>>

\* After a partial revert, a daemon starts for the kinds still flipped. It does not resume the removed kind.
KernelStartOther == /\ ~kAlive /\ lock = "none" /\ ~flipped
                    /\ kAlive' = TRUE /\ lock' = "kernel" /\ kRun' = FALSE
                    /\ UNCHANGED <<flipped, owner, lRun>>

LegacyTakeover == /\ TAKEOVER # "none" /\ ~flipped /\ owner = "kernel"
                  /\ IF TAKEOVER = "lock"
                        THEN lock = "none" /\ lock' = "legacy"
                        ELSE UNCHANGED lock
                  /\ owner' = "legacy"
                  /\ UNCHANGED <<flipped, kAlive, kRun, lRun>>

LegacyReleaseLock == lock = "legacy" /\ lock' = "none" /\ UNCHANGED <<flipped, kAlive, owner, kRun, lRun>>
LegacyRun == owner = "legacy" /\ ~lRun /\ lRun' = TRUE /\ UNCHANGED <<flipped, kAlive, lock, owner, kRun>>
LegacyStop == lRun /\ lRun' = FALSE /\ UNCHANGED <<flipped, kAlive, lock, owner, kRun>>

Next == Revert \/ KernelDrain \/ KernelNotice \/ KernelCrash \/ KernelStart \/ KernelStartOther
        \/ LegacyTakeover \/ LegacyReleaseLock \/ LegacyRun \/ LegacyStop
Spec == Init /\ [][Next]_vars

\* One engine runs the task at a time.
NoDualExecution == ~(kRun /\ lRun)
\* After a revert, a task owned by a dead kernel can always be taken over.
NotStranded == (~flipped /\ ~kAlive /\ owner = "kernel") => ENABLED LegacyTakeover
====
