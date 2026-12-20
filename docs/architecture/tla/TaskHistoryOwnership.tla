---- MODULE TaskHistoryOwnership ----
(* Source: a persisted engine marker at historyItemSchema.
   Sink: recordEngine on a successfully parsed history item.
   Failure: a present marker becomes legacy or is silently lost.
   Invariant: preserve known owners, default absent, reject unknown.
   Expected: pre-change parsing loses the engine field.
   Cost: three configs, four input states per config.
   Findings: Strip and Catch lose a present marker. Strict preserves it.
   Review ratchet: covered 0, added 0, gap 0. *)
CONSTANT Mode
VARIABLE marker

Init == marker \in {"absent", "legacy", "kernel", "unknown"}
Next == UNCHANGED marker
Spec == Init /\ [][Next]_marker

Parsed ==
    CASE Mode = "Strip" -> "absent"
      [] Mode = "Catch" /\ marker = "unknown" -> "absent"
      [] marker = "unknown" -> "rejected"
      [] OTHER -> marker

ReadOwner == IF Parsed = "absent" THEN "legacy" ELSE Parsed

OwnerPreserved ==
    CASE marker = "absent" -> ReadOwner = "legacy"
      [] marker = "unknown" -> ReadOwner = "rejected"
      [] OTHER -> ReadOwner = marker
====
