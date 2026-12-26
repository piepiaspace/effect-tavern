---- MODULE PersonaLifecycle ----
EXTENDS FiniteSets

(*
  Model-checks the #275 Persona lifecycle across library personas, default star,
  card.persona, effectivePov, local.persona, story (persona, yields), CardView, and PersonaPicker.

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/PersonaLifecycle.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/PersonaLifecycleBroken.cfg packages/runtime/spec/PersonaLifecycle.tla
    # or: vp run verify:spec

  Code mapping (confirmed against commit 2b7cdec):
  - packages/runtime/src/library.ts : storyPersona (L64-L72)
  - packages/runtime/src/layer.ts   : resolveWithTrace persona resolution (L230-L233)
  - packages/server/src/library.ts  : personaFor (L349-L358), stories.create/persona/follow (L589-L604),
                                      view (L638-L663), personas.put/del (L1013-L1029)
  - packages/server/src/sqlite-assets.ts : personaDelRelated (L83-L88)
  - packages/client/src/dialogs.tsx : PersonaPicker picked() (L82-L87)

  Bounds:
  - AllPersonas = {"p1", "p2"} (~3,703 distinct states, depth 8).
  - Leaves out local checkpoint revert (missingPersona conflict) and multi-tab UI concurrency.
*)

CONSTANTS
  AllPersonas,
  DropSetsYields \* TRUE: current code (sqlite-assets.ts personaDelRelated); FALSE: pre-#275 bug (mutes card.persona on delete)

VARIABLES
  alive,          \* SUBSET AllPersonas
  defaultP,       \* "null" \cup AllPersonas
  hasCardP,       \* BOOLEAN: hasCardPersona(card)
  povNone,        \* BOOLEAN: effectivePov === "none"
  localPick,      \* "follow" | "none" | AllPersonas

  storyExists,    \* BOOLEAN
  storyP,         \* "null" \cup AllPersonas
  storyYields,    \* BOOLEAN

  lastAction,
  prevStoryEff

vars == <<
  alive, defaultP, hasCardP, povNone, localPick,
  storyExists, storyP, storyYields,
  lastAction, prevStoryEff
>>

PersonaFor(pick) ==
  IF pick /= "follow" THEN
    [id |-> IF pick = "none" THEN "null" ELSE pick, yields |-> FALSE]
  ELSE
    [id |-> IF hasCardP \/ povNone THEN "null" ELSE defaultP, yields |-> TRUE]

StoryPersona(id, y) ==
  IF id = "null" THEN
    IF ~y THEN [kind |-> "null", id |-> "null", yields |-> FALSE]
    ELSE [kind |-> "undef", id |-> "null", yields |-> TRUE]
  ELSE IF id \in alive THEN
    [kind |-> "player", id |-> id, yields |-> y]
  ELSE
    [kind |-> "undef", id |-> "null", yields |-> y]

ResolveEff(worn) ==
  IF povNone \/ worn.kind = "null" THEN "empty"
  ELSE IF (worn.kind = "undef" \/ worn.yields) /\ hasCardP THEN "card"
  ELSE IF worn.kind = "player" THEN worn.id
  ELSE "empty"

StoryWorn == StoryPersona(storyP, storyYields)
StoryEff  == ResolveEff(StoryWorn)

ViewPersona ==
  IF povNone \/ (storyYields /\ hasCardP) THEN "null"
  ELSE IF StoryWorn.kind = "player" THEN StoryWorn.id
  ELSE "null"

ViewChoice ==
  IF storyYields THEN "follow"
  ELSE IF storyP = "null" THEN "none"
  ELSE "picked"

ViewFollows ==
  IF hasCardP \/ povNone THEN "null" ELSE defaultP

PickerSelected ==
  IF ViewChoice = "follow" /\ ViewPersona = ViewFollows THEN "FOLLOW"
  ELSE IF ViewPersona = "null" THEN "NONE"
  ELSE ViewPersona

Init ==
  /\ alive = {}
  /\ defaultP = "null"
  /\ hasCardP = FALSE
  /\ povNone = FALSE
  /\ localPick = "follow"
  /\ storyExists = FALSE
  /\ storyP = "null"
  /\ storyYields = FALSE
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
        /\ UNCHANGED <<hasCardP, povNone, localPick, storyExists, storyP, storyYields>>

SetDefault(d) ==
  /\ d \in (alive \cup {"null"})
  /\ d /= defaultP
  /\ defaultP' = d
  /\ lastAction' = "set_default"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<alive, hasCardP, povNone, localPick, storyExists, storyP, storyYields>>

DeletePersona(p) ==
  /\ p \in alive
  /\ alive' = alive \ {p}
  /\ defaultP' = IF defaultP = p THEN "null" ELSE defaultP
  /\ localPick' = IF localPick = p THEN "follow" ELSE localPick
  /\ storyP' = IF storyExists /\ storyP = p THEN "null" ELSE storyP
  /\ storyYields' = IF storyExists /\ storyP = p THEN DropSetsYields ELSE storyYields
  /\ lastAction' = "delete_persona"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<hasCardP, povNone, storyExists>>

EditCard(newHasCardP, newPovNone) ==
  /\ (newHasCardP /= hasCardP \/ newPovNone /= povNone)
  /\ hasCardP' = newHasCardP
  /\ povNone' = newPovNone
  /\ lastAction' = "edit_card"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<alive, defaultP, localPick, storyExists, storyP, storyYields>>

SetLocalPick(pick) ==
  /\ pick \in ({"follow", "none"} \cup alive)
  /\ pick /= localPick
  /\ localPick' = pick
  /\ lastAction' = "set_local"
  /\ prevStoryEff' = IF storyExists THEN StoryEff ELSE "empty"
  /\ UNCHANGED <<alive, defaultP, hasCardP, povNone, storyExists, storyP, storyYields>>

CreateStory ==
  /\ ~storyExists
  /\ LET res == PersonaFor(localPick)
     IN /\ storyExists' = TRUE
        /\ storyP' = res.id
        /\ storyYields' = res.yields
        /\ lastAction' = "create_story"
        /\ prevStoryEff' = "empty"
        /\ UNCHANGED <<alive, defaultP, hasCardP, povNone, localPick>>

StoryPick(pick) ==
  /\ storyExists
  /\ pick \in ({"null"} \cup alive)
  /\ storyP' = pick
  /\ storyYields' = FALSE
  /\ lastAction' = "story_pick"
  /\ prevStoryEff' = StoryEff
  /\ UNCHANGED <<alive, defaultP, hasCardP, povNone, localPick, storyExists>>

StoryFollow ==
  /\ storyExists
  /\ LET res == PersonaFor("follow")
     IN /\ storyP' = res.id
        /\ storyYields' = res.yields
        /\ lastAction' = "story_follow"
        /\ prevStoryEff' = StoryEff
        /\ UNCHANGED <<alive, defaultP, hasCardP, povNone, localPick, storyExists>>

Next ==
  \/ \E p \in AllPersonas, m \in {"true", "false", "absent"} : AddPersona(p, m)
  \/ \E d \in (AllPersonas \cup {"null"}) : SetDefault(d)
  \/ \E p \in AllPersonas : DeletePersona(p)
  \/ \E hc \in BOOLEAN, pn \in BOOLEAN : EditCard(hc, pn)
  \/ \E pk \in ({"follow", "none"} \cup AllPersonas) : SetLocalPick(pk)
  \/ CreateStory
  \/ \E pk \in ({"null"} \cup AllPersonas) : StoryPick(pk)
  \/ StoryFollow

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ alive \subseteq AllPersonas
  /\ defaultP \in ({"null"} \cup AllPersonas)
  /\ hasCardP \in BOOLEAN
  /\ povNone \in BOOLEAN
  /\ localPick \in ({"follow", "none"} \cup AllPersonas)
  /\ storyExists \in BOOLEAN
  /\ storyP \in ({"null"} \cup AllPersonas)
  /\ storyYields \in BOOLEAN

NoDanglingIds ==
  /\ (defaultP /= "null" => defaultP \in alive)
  /\ (localPick \in AllPersonas => localPick \in alive)
  /\ (storyExists /\ storyP /= "null" => storyP \in alive)

PovNoneAlwaysEmpty ==
  (storyExists /\ povNone) => (StoryEff = "empty" /\ ViewPersona = "null")

ExplicitNoneAlwaysEmpty ==
  (storyExists /\ storyP = "null" /\ ~storyYields) => (StoryEff = "empty")

ViewMatchesRuntime ==
  storyExists =>
    (IF StoryEff \in AllPersonas THEN ViewPersona = StoryEff ELSE ViewPersona = "null")

ExistingStoryIsolated ==
  (storyExists /\ lastAction \in {"set_default", "set_local", "add_persona"}) =>
    (StoryEff = prevStoryEff)

PickerMatchesReality ==
  (storyExists /\ ~povNone) =>
    /\ (StoryEff = "card" => PickerSelected = "FOLLOW")
    /\ (StoryEff \in AllPersonas => PickerSelected \in {"FOLLOW", StoryEff})
    /\ (ViewChoice = "none" => PickerSelected = "NONE")
    /\ (ViewChoice = "picked" => PickerSelected = StoryEff)

DeleteDoesNotMuteCard ==
  (storyExists /\ lastAction = "delete_persona" /\ hasCardP /\ ~povNone /\ prevStoryEff \in AllPersonas /\ prevStoryEff \notin alive) =>
    (StoryEff = "card")

====
