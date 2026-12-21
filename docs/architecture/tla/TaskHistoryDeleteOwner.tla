---- MODULE TaskHistoryDeleteOwner ----
(* Source: TaskHistoryStore.deleteMany and the locked deleteJsonFile read.
   Sink: descendant traversal and provider task-directory cleanup.
   Failure: a cascade deletes a foreign branch or data with no ownership record.
   Invariants: block deletion and cleanup unless the branch is locally owned.
   Expected: each weakened gate admits a destructive effect.
   Cost: one candidate branch, one descendant and three disk owner states.
   Findings: missing owner, result, or cascade checks permit unsafe deletion.
   Review ratchet: covered 0, added 2, gap 2.
   Queue scheduling is outside the model. Provider integration checks independence
   from history transitions and recovery from a rejected delete. *)
CONSTANT Mode
VARIABLES owner, phase, record, descendant, directory
vars == <<owner, phase, record, descendant, directory>>
Init == /\ owner \in {"legacy", "kernel", "missing"}
        /\ phase = "requested"
        /\ record = (owner # "missing")
        /\ descendant = TRUE /\ directory = TRUE
DeleteRecord ==
    /\ phase = "requested"
    /\ LET accepted == owner = "legacy"
                     \/ (owner = "kernel" /\ Mode = "NoOwnerGuard")
                     \/ (owner = "missing" /\ Mode = "MissingAccepted")
       IN /\ record' = (record /\ ~accepted)
          /\ phase' = IF accepted THEN "accepted" ELSE "declined"
    /\ UNCHANGED <<owner, descendant, directory>>
Cleanup ==
    /\ phase \in {"accepted", "declined"}
    /\ directory' = (phase = "declined" /\ Mode # "NoResultCheck")
    /\ descendant' = (phase = "declined" /\ Mode # "NoCascadeGuard")
    /\ phase' = "done"
    /\ UNCHANGED <<owner, record>>
Next == DeleteRecord \/ Cleanup
Spec == Init /\ [][Next]_vars
RecordProtected == owner = "kernel" => record
DirectoryProtected == owner # "legacy" => directory
DescendantProtected == owner # "legacy" => descendant
====
