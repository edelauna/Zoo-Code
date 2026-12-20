---- MODULE TaskHistoryOwnership ----
(* Source: a persisted engine marker at historyItemSchema.
   Sink: the engine marker on a parsed history item.
   Failure: a present marker becomes legacy or is silently lost.
   Invariant: preserve known and absent markers, reject unknown.
   Expected: pre-change parsing loses the engine field.
   Cost: three configs, four input states per config.
   Findings: Strip and Catch lose a present marker. Strict preserves it.
   The model checks the abstract contract. Vitest checks the actual schema.
   Review ratchet: covered 0, added 0, gap 1.
   Fork PR #74, Claude round 1: the schema is outside this model.
   Use disjoint parser cases. Check the actual enum inputs in Vitest. *)
CONSTANT Mode
VARIABLE marker

Init == marker \in {"absent", "legacy", "kernel", "unknown"}
Next == UNCHANGED marker
Spec == Init /\ [][Next]_marker

Parsed ==
    IF Mode = "Strip" THEN "absent"
    ELSE IF marker = "unknown" THEN
        IF Mode = "Catch" THEN "absent" ELSE "rejected"
    ELSE marker

OwnerPreserved ==
    IF marker = "unknown" THEN Parsed = "rejected" ELSE Parsed = marker
====
