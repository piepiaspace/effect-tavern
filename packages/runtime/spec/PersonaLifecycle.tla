---- MODULE PersonaLifecycle ----
EXTENDS FiniteSets

(*
  Model-checks the 2.0 (#391) explicit 3-way PersonaChoice lifecycle across library personas,
  default star, card.persona, story choices (`card | persona | none`), and CardView.

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/PersonaLifecycle.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/PersonaLifecycleBroken.cfg packages/runtime/spec/PersonaLifecycle.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/card.ts        : wornPersona
  - packages/runtime/src/layer.ts       : initialPersonaChoice, resolveWithTrace
  - packages/server/src/sqlite-assets.ts: personaDelRelated
  - packages/server/src/library-picks.ts: resolveRows
*)

CONSTANTS
  AllPersonas,
  DropFallsBackToCard \* TRUE: v52 code (sqlite-assets.ts personaDelRelated); FALSE: bug that forces "none" on card with own persona

VARIABLES
  alive,          \* SUBSET AllPersonas
  defaultP,       \* "null" \cup AllPersonas
  hasCardP,       \* BOOLEAN: hasCardPersona(card)

  storyExists,    \* BOOLEAN
  storyKind,      \* "card" | "persona" | "none"
  storyP,         \* "null" \cup AllPersonas (non-null iff storyKind = "persona")

  lastAction,
  prevStoryEff

vars == <<
  alive, defaultP, hasCardP,
  storyExists, storyKind, storyP,
  lastAction, prevStoryEff
>>

InitialChoice ==
  IF hasCardP THEN [kind |-> "card", id |-> "null"]
  ELSE IF defaultP /= "null" THEN [kind |-> "persona", id |-> defaultP]
  ELSE [kind |-> "none", id |-> "null"]

ResolveEff(kind, id) ==
  IF kind = "none" THEN "empty"
  ELSE IF kind = "card" THEN (IF hasCardP THEN "card" ELSE "empty")
  ELSE IF id \in alive THEN id
  ELSE "empty"

StoryEff == ResolveEff(storyKind, storyP)

ViewPersona ==
  IF storyKind = "persona" /\ storyP \in alive THEN storyP ELSE "null"

Init ==
  /\ alive = {}
  /\ defaultP = "null"
  /\ hasCardP = FALSE
  /\ storyExists = FALSE
  /\ storyKind = "none"
  /\ storyP = "null"
  /\ lastAction = "init"
  /\ prevStoryEff = "empty"

AddPersona(p, mark) ==
  /\ p \in AllPersonas
  /\ p \notin alive
  /\ LET first == (alive = {})
         newDef == IF mark = "true" \/ (mark = "absent" /\ first) THEN p
                   ELSE IF mark = "false" /\ defaultP = p THEN "null"
                   ELSE defaultP
     IN /\ alive' = alive \cup {p}
        /\ defaultP' = newDef
        /\ lastAction' = "add_persona"
        /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
        /\ UNCHANGED <<hasCardP, storyExists, storyKind, storyP>>

SetDefault(d) ==
  /\ d \in (alive \cup {"null"})
  /\ d /= defaultP
  /\ defaultP' = d
  /\ lastAction' = "set_default"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<alive, hasCardP, storyExists, storyKind, storyP>>

DeletePersona(p) ==
  /\ p \in alive
  /\ alive' = alive \ {p}
  /\ defaultP' = IF defaultP = p THEN "null" ELSE defaultP
  /\ storyP' = IF storyExists /\ storyKind = "persona" /\ storyP = p THEN "null" ELSE storyP
  /\ storyKind' = IF storyExists /\ storyKind = "persona" /\ storyP = p
                  THEN (IF DropFallsBackToCard /\ hasCardP THEN "card" ELSE "none")
                  ELSE storyKind
  /\ lastAction' = "delete_persona"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<hasCardP, storyExists>>

EditCard(newHasCardP) ==
  /\ newHasCardP /= hasCardP
  /\ hasCardP' = newHasCardP
  /\ lastAction' = "edit_card"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<alive, defaultP, storyExists, storyKind, storyP>>

CreateStoryDefault ==
  /\ ~storyExists
  /\ LET res == InitialChoice
     IN /\ storyExists' = TRUE
        /\ storyKind' = res.kind
        /\ storyP' = res.id
        /\ lastAction' = "create_story"
        /\ prevStoryEff' = "empty"
        /\ UNCHANGED <<alive, defaultP, hasCardP>>

CreateStoryDraft(kind, id) ==
  /\ ~storyExists
  /\ ((kind \in {"card", "none"} /\ id = "null") \/ (kind = "persona" /\ id \in alive))
  /\ storyExists' = TRUE
  /\ storyKind' = kind
  /\ storyP' = id
  /\ lastAction' = "create_story"
  /\ prevStoryEff' = "empty"
  /\ UNCHANGED <<alive, defaultP, hasCardP>>

StoryPatchPersona(kind, id) ==
  /\ storyExists
  /\ ((kind \in {"card", "none"} /\ id = "null") \/ (kind = "persona" /\ id \in alive))
  /\ storyKind' = kind
  /\ storyP' = id
  /\ lastAction' = "story_patch"
  /\ prevStoryEff' = StoryEff
  /\ UNCHANGED <<alive, defaultP, hasCardP, storyExists>>

Next ==
  \/ \E p \in AllPersonas, m \in {"true", "false", "absent"} : AddPersona(p, m)
  \/ \E d \in (AllPersonas \cup {"null"}) : SetDefault(d)
  \/ \E p \in AllPersonas : DeletePersona(p)
  \/ \E hc \in BOOLEAN : EditCard(hc)
  \/ CreateStoryDefault
  \/ \E k \in {"card", "persona", "none"}, id \in (AllPersonas \cup {"null"}) : CreateStoryDraft(k, id)
  \/ \E k \in {"card", "persona", "none"}, id \in (AllPersonas \cup {"null"}) : StoryPatchPersona(k, id)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ alive \subseteq AllPersonas
  /\ defaultP \in ({"null"} \cup AllPersonas)
  /\ hasCardP \in BOOLEAN
  /\ storyExists \in BOOLEAN
  /\ storyKind \in {"card", "persona", "none"}
  /\ storyP \in ({"null"} \cup AllPersonas)

NoDanglingIds ==
  /\ (defaultP /= "null" => defaultP \in alive)
  /\ (storyExists => ((storyKind = "persona") <=> (storyP /= "null")))
  /\ (storyExists /\ storyP /= "null" => storyP \in alive)

ExplicitNoneAlwaysEmpty ==
  (storyExists /\ storyKind = "none") => (StoryEff = "empty")

ViewMatchesRuntime ==
  storyExists =>
    (IF StoryEff \in AllPersonas THEN ViewPersona = StoryEff ELSE ViewPersona = "null")

ExistingStoryIsolated ==
  (storyExists /\ lastAction \in {"set_default", "add_persona"}) =>
    (StoryEff = prevStoryEff)

DeleteDoesNotMuteCard ==
  (storyExists /\ lastAction = "delete_persona" /\ hasCardP /\ prevStoryEff \in AllPersonas /\ prevStoryEff \notin alive) =>
    (StoryEff = "card")

====
