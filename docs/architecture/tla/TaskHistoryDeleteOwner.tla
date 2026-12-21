---- MODULE TaskHistoryDeleteOwner ----
(* Source: TaskHistoryStore.deleteMany and the locked deleteJsonFile read.
   Sink: provider task-directory cleanup.
   Failure: a cascade deletes a foreign task or its directory.
   Invariants: record deletion and directory cleanup require ownership.
   Expected: weakening either gate lets a foreign deletion proceed.
   Cost: one cascade child and two owner values.
   Findings: each weakened config violates its deletion invariant.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLES owner, phase, record, directory
vars == <<owner, phase, record, directory>>
Init == /\ owner \in {"legacy", "kernel"}
        /\ phase = "requested" /\ record = TRUE /\ directory = TRUE
DeleteRecord ==
    /\ phase = "requested"
    /\ record' = (owner # "legacy" /\ Mode # "NoOwnerGuard")
    /\ phase' = IF record' THEN "declined" ELSE "accepted"
    /\ UNCHANGED <<owner, directory>>
Cleanup ==
    /\ phase \in {"accepted", "declined"}
    /\ directory' = (phase = "declined" /\ Mode # "NoResultCheck")
    /\ phase' = "done"
    /\ UNCHANGED <<owner, record>>
Next == DeleteRecord \/ Cleanup
Spec == Init /\ [][Next]_vars
RecordProtected == owner = "kernel" => record
DirectoryProtected == owner = "kernel" => directory
====
