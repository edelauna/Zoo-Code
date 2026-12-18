# Review models

A design review of ADR-0007 produced these TLA+ models. Each model has a broken configuration (`BROKEN = TRUE`) that reproduces a hazard in the first daemon design, and a fixed configuration (`BROKEN = FALSE`) that applies the fix.

| Model                                     | Invariant             | Hazard                                                                                                                                                        | Fix                                                                                                                                     |
| ----------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `EngineOwner.tla`, `EngineOwnerRecov.tla` | `NoDualExecution`     | A legacy window marks a daemon task interrupted and resumes it while the daemon still runs it. Daemon recovery replays a run without reading the task record. | The task record names its owner engine. Both engines change it only under the owner lock, and recovery cancels a run it no longer owns. |
| `ApprovalLoss.tla`                        | `NoLostApproval`      | The approval is shown as given, then the daemon crashes before the run receives it.                                                                           | Deliver the approval to the run first. The UI state follows from that write.                                                            |
| `IdleExit.tla`                            | `NoRerunWithoutCrash` | Idle shutdown exits while a queued step starts, so the step runs again with no recorded crash.                                                                | Stop the queue and drain running steps before exit. Count active runs, not running steps.                                               |

Results with TLC (`tla2tools.jar`):

| Spec               | Config                  | Result             |
| ------------------ | ----------------------- | ------------------ |
| `EngineOwner`      | `EngineOwner.cfg`       | Invariant violated |
| `EngineOwner`      | `EngineOwnerFixed.cfg`  | Pass, 59 states    |
| `EngineOwnerRecov` | `EngineOwnerFixed.cfg`  | Pass, 59 states    |
| `ApprovalLoss`     | `ApprovalLoss.cfg`      | Invariant violated |
| `ApprovalLoss`     | `ApprovalLossFixed.cfg` | Pass, 20 states    |
| `IdleExit`         | `IdleExit.cfg`          | Invariant violated |
| `IdleExit`         | `IdleExitFixed.cfg`     | Pass, 62 states    |

Run one:

```bash
java -cp tla2tools.jar tlc2.TLC -config EngineOwnerFixed.cfg EngineOwner.tla
```

These models describe the first daemon design (Workflow SDK, action log). The fixes carry over to the kernel journal in ADR-0007. A phase 1 task moves the models into `docs/architecture/tla/` and wires them into `check.sh`.

## Round 2 (`r2/`)

The second review round produced `DelegOwner.tla`. A parent and its delegated child can belong to different engines after the user changes `zoo.taskEngine`.

| Config                    | Invariant                                    | Result                                                                                                                                    |
| ------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Broken.cfg`              | `NoForeignInterrupt`                         | Violated, 4-state trace. Legacy reconciliation marks a daemon-owned child as interrupted through its parent.                              |
| `Fixed.cfg`               | `NoParentChildOverlap`, `NoForeignInterrupt` | Pass, 8 states. A child gets its parent's engine, and a pair write needs the writer to own both records.                                  |
| `Strand.cfg`              | `NotStranded`                                | Violated, 5-state trace. A dead daemon's task stays owned by the daemon after rollback.                                                   |
| `StrandFixed.cfg` (added) | `NotStranded`                                | Pass, 8 states. This passes only because child inheritance avoids the scenario. It does not test a takeover rule. `r3/Takeover.tla` does. |

## Round 3 (`r3/`)

Models written while fixing round 2. Each has broken and fixed configurations.

| Spec             | Config                             | Invariants                                    | Result                                                                                                      |
| ---------------- | ---------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `Takeover`       | `Takeover.none.cfg`                | `NoDualExecution`, `NotStranded`              | `NotStranded` violated, 3 states. Without a takeover rule, a dead kernel's task is stranded after rollback. |
| `Takeover`       | `Takeover.nolock.cfg`              | same                                          | `NoDualExecution` violated, 4 states. Taking over without the kernel lock lets both engines run the task.   |
| `Takeover`       | `Takeover.lock.cfg`                | same                                          | Pass, 10 states                                                                                             |
| `StepClasses`    | `StepClasses.effectFirst.cfg`      | `AtMostOnce`                                  | Violated, 7 states. The side effect runs before the intent.                                                 |
| `StepClasses`    | `StepClasses.relaxedIntent.cfg`    | `AtMostOnce`                                  | Violated, 9 states. A power loss drops a relaxed intent commit.                                             |
| `StepClasses`    | `StepClasses.fixed.cfg`            | `AtMostOnce`                                  | Pass, 31 states                                                                                             |
| `IdleDrain`      | `IdleDrain.broken.cfg`             | `NoRerunWithoutRecord`                        | Violated, 6 states                                                                                          |
| `IdleDrain`      | `IdleDrain.fixed.cfg`              | `NoRerunWithoutRecord`                        | Pass, 140 states. Covers the idle and upgrade triggers, the drain timeout, and a stop of a hung daemon.     |
| `IdempotentEdit` | `IdempotentEdit.noAfterCheck.cfg`  | `AppliedOnce`, `NoClobber`, `NoFalseConflict` | `NoFalseConflict` violated, 5 states. An edit that applied before a crash is reported as a conflict.        |
| `IdempotentEdit` | `IdempotentEdit.noBeforeCheck.cfg` | same                                          | `NoClobber` violated, 3 states. The edit overwrites a change made by someone else.                          |
| `IdempotentEdit` | `IdempotentEdit.fixed.cfg`         | same                                          | Pass, 27 states                                                                                             |

## Limits of the models

- `Takeover` covers the kernel-to-legacy direction only. ADR-0007 has no legacy-to-kernel takeover: a legacy task moves to the kernel only as a fork.
- In `DelegOwner` `Fixed.cfg`, child inheritance means a parent and child never have different engines, so the pair-write rule is stated but never exercised.
- `IdleExit` and `IdleDrain` check that a step runs again only after the journal records why. The stronger rule, that an at-most-once step never runs again, is checked by `StepClasses`.
- `StepClasses` models one step. Its `Begin` guard (no existing intent) carries most of the property. The intent record has no executed test yet.
