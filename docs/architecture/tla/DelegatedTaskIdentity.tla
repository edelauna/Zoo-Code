---- MODULE DelegatedTaskIdentity ----
(* Source: delegateParentAndOpenChild and taskMetadata.
   Sink: the child history persists origin and kind.
   Failure: defaulting a child's kind independently, or ignoring its parent's origin.
   Invariant: a new child has the parent's effective origin and exact kind.
   Expected: copying the parent preserves ACP origin and historical absent kind.
   Cost: one parent, one child and optional metadata.
   Findings: either independent default admits an identity mismatch.
   The merge and resume paths are covered by separate tests.
   check.sh: 12 safe states; IndependentOrigin and IndependentKind violate their matching invariant.
   Review ratchet for #82: covered 0, added 2, gap 0. *)
CONSTANT Mode
VARIABLES parentOrigin, parentKind, childOrigin, childKind, created
vars == <<parentOrigin, parentKind, childOrigin, childKind, created>>
Init == /\ parentOrigin \in {"absent", "ide", "acp"}
        /\ parentKind \in {"absent", "vscode-top-level"}
        /\ childOrigin = "absent" /\ childKind = "absent" /\ created = FALSE
EffectiveOrigin == IF parentOrigin = "absent" THEN "ide" ELSE parentOrigin
Create ==
    /\ ~created
    /\ childOrigin' = IF Mode = "IndependentOrigin" THEN "ide" ELSE EffectiveOrigin
    /\ childKind' = IF Mode = "IndependentKind" THEN "vscode-top-level" ELSE parentKind
    /\ created' = TRUE
    /\ UNCHANGED <<parentOrigin, parentKind>>
Spec == Init /\ [][Create]_vars
InheritOrigin == created => childOrigin = EffectiveOrigin
InheritKind == created => childKind = parentKind
====
