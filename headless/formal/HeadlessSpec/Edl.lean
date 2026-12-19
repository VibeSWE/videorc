/-!
# Non-Destructive EDL (Edit Decision List) & Timeline Invariants

Formally verifies the core editing model shared between the headless MCP tools
and the fallback thin web UI:
- Source assets are immutable and strictly positive in duration.
- Clips reference valid, non-empty intervals `[srcStartMs, srcEndMs)` within their source asset.
- Trimming, splitting, and removing spans preserve well-formedness and never drift duration.
- Mapping an edited timeline timestamp back to a source frame is total and strictly in-bounds
  (guaranteeing frame annotations and FFmpeg seeks never hit invalid timestamps).
- Undo/redo history stacks preserve exact states and well-formedness.
-/

namespace HeadlessSpec.Edl

/-- An immutable source media asset on the shared PVC (e.g., an original Videorc recording). -/
structure SourceAsset where
  id : String
  durationMs : Nat
  deriving DecidableEq, Repr

/-- Lookup function mapping a source asset ID to its known duration in milliseconds. -/
abbrev AssetDurations := String → Option Nat

/-- A single non-destructive clip segment on a timeline. -/
structure Clip where
  sourceId : String
  srcStartMs : Nat
  srcEndMs : Nat
  label : String := ""
  deriving DecidableEq, Repr

namespace Clip

/-- Duration of a clip in milliseconds. -/
def durationMs (c : Clip) : Nat :=
  c.srcEndMs - c.srcStartMs

/-- A clip is well-formed relative to `assets` iff its source exists and
    `srcStartMs < srcEndMs ≤ assetDuration`. -/
def WellFormed (assets : AssetDurations) (c : Clip) : Prop :=
  ∃ dur, assets c.sourceId = some dur ∧ c.srcStartMs < c.srcEndMs ∧ c.srcEndMs ≤ dur

/-- A well-formed clip always has strictly positive duration. -/
theorem durationMs_pos {assets : AssetDurations} {c : Clip}
    (hwf : c.WellFormed assets) : 0 < c.durationMs := by
  rcases hwf with ⟨_, _, hlt, _⟩
  unfold durationMs
  omega

/-- Safe trim of a clip to `[newStart, newEnd)`. Returns `none` if out-of-bounds or empty. -/
def trim (c : Clip) (newStart newEnd : Nat) : Option Clip :=
  if c.srcStartMs ≤ newStart ∧ newStart < newEnd ∧ newEnd ≤ c.srcEndMs then
    some { c with srcStartMs := newStart, srcEndMs := newEnd }
  else
    none

/-- Any successful trim preserves well-formedness and never exceeds the source asset duration. -/
theorem trim_preserves_wf {assets : AssetDurations} {c c' : Clip} {newStart newEnd : Nat}
    (hwf : c.WellFormed assets)
    (htrim : c.trim newStart newEnd = some c') :
    c'.WellFormed assets := by
  unfold trim at htrim
  split at htrim
  · rename_i hcond
    injection htrim with heq
    subst heq
    rcases hwf with ⟨dur, hasset, _, hle⟩
    exact ⟨dur, hasset, hcond.2.1, Nat.le_trans hcond.2.2 hle⟩
  · cases htrim

/-- Trimming never increases clip duration. -/
theorem trim_duration_le {c c' : Clip} {newStart newEnd : Nat}
    (htrim : c.trim newStart newEnd = some c') :
    c'.durationMs ≤ c.durationMs := by
  unfold trim at htrim
  split at htrim
  · rename_i hcond
    injection htrim with heq
    subst heq
    unfold durationMs
    dsimp only
    omega
  · cases htrim

/-- Split a clip at a strictly interior offset `offsetMs` (`0 < offsetMs < c.durationMs`). -/
def splitAt (c : Clip) (offsetMs : Nat) : Option (Clip × Clip) :=
  if 0 < offsetMs ∧ offsetMs < c.durationMs then
    let splitPt := c.srcStartMs + offsetMs
    let left : Clip := { c with srcEndMs := splitPt }
    let right : Clip := { c with srcStartMs := splitPt }
    some (left, right)
  else
    none

/-- Splitting a valid clip produces two valid clips. -/
theorem splitAt_preserves_wf {assets : AssetDurations} {c left right : Clip} {offsetMs : Nat}
    (hwf : c.WellFormed assets)
    (hsplit : c.splitAt offsetMs = some (left, right)) :
    left.WellFormed assets ∧ right.WellFormed assets := by
  unfold splitAt at hsplit
  split at hsplit
  · rename_i hcond
    injection hsplit with heq
    rcases Prod.mk.inj heq with ⟨hl, hr⟩
    subst hl; subst hr
    rcases hwf with ⟨dur, hasset, hlt, hle⟩
    unfold durationMs at hcond
    constructor
    · exact ⟨dur, hasset, by dsimp only; omega, by dsimp only; omega⟩
    · exact ⟨dur, hasset, by dsimp only; omega, hle⟩
  · cases hsplit

/-- Splitting conserves total duration with zero drift. -/
theorem splitAt_conserves_duration {c left right : Clip} {offsetMs : Nat}
    (hsplit : c.splitAt offsetMs = some (left, right)) :
    left.durationMs + right.durationMs = c.durationMs := by
  unfold splitAt at hsplit
  split at hsplit
  · rename_i hcond
    injection hsplit with heq
    rcases Prod.mk.inj heq with ⟨hl, hr⟩
    subst hl; subst hr
    unfold durationMs at *
    dsimp only
    omega
  · cases hsplit

/-- Splitting produces a seamless join: `left.srcEndMs = right.srcStartMs`. -/
theorem splitAt_contiguous {c left right : Clip} {offsetMs : Nat}
    (hsplit : c.splitAt offsetMs = some (left, right)) :
    left.srcEndMs = right.srcStartMs := by
  unfold splitAt at hsplit
  split at hsplit
  · injection hsplit with heq
    rcases Prod.mk.inj heq with ⟨hl, hr⟩
    subst hl; subst hr
    rfl
  · cases hsplit

/-- Remove a source-time span `[remStart, remEnd)` from a single clip (Clean-Cut / silence cut).
    Returns 0, 1, or 2 replacement clips. -/
def removeSpan (c : Clip) (remStart remEnd : Nat) : List Clip :=
  if remEnd ≤ c.srcStartMs ∨ c.srcEndMs ≤ remStart ∨ remEnd ≤ remStart then
    [c]
  else
    let left :=
      if c.srcStartMs < remStart then
        [{ c with srcEndMs := remStart }]
      else
        []
    let right :=
      if remEnd < c.srcEndMs then
        [{ c with srcStartMs := remEnd }]
      else
        []
    left ++ right

/-- Removing any span from a valid clip only yields valid clips. -/
theorem removeSpan_preserves_wf {assets : AssetDurations} {c : Clip} {remStart remEnd : Nat}
    (hwf : c.WellFormed assets) :
    ∀ c' ∈ c.removeSpan remStart remEnd, c'.WellFormed assets := by
  rcases hwf with ⟨dur, hasset, hlt, hle⟩
  unfold removeSpan
  split
  · intro c' hc'
    simp only [List.mem_singleton] at hc'
    subst hc'
    exact ⟨dur, hasset, hlt, hle⟩
  · rename_i hnot
    intro c' hc'
    simp only [List.mem_append] at hc'
    rcases hc' with hleft | hright
    · split at hleft
      · rename_i hl
        simp only [List.mem_singleton] at hleft
        subst hleft
        exact ⟨dur, hasset, hl, by dsimp only; omega⟩
      · simp at hleft
    · split at hright
      · rename_i hr
        simp only [List.mem_singleton] at hright
        subst hright
        exact ⟨dur, hasset, hr, hle⟩
      · simp at hright

end Clip

/-- A timeline (or named "take") is an ordered list of non-destructive clips. -/
abbrev Timeline := List Clip

namespace Timeline

/-- Total output duration of a timeline in milliseconds. -/
def totalDurationMs : Timeline → Nat
  | [] => 0
  | c :: cs => c.durationMs + totalDurationMs cs

/-- Every clip in a well-formed timeline is valid against `assets`. -/
def WellFormed (assets : AssetDurations) (tl : Timeline) : Prop :=
  ∀ c ∈ tl, c.WellFormed assets

theorem totalDurationMs_append (a b : Timeline) :
    totalDurationMs (a ++ b) = totalDurationMs a + totalDurationMs b := by
  induction a with
  | nil => simp [totalDurationMs]
  | cons c cs ih =>
    simp [totalDurationMs, ih, Nat.add_assoc]

/-- Removing a span from a clip never increases total duration. -/
theorem removeSpan_duration_le (c : Clip) (remStart remEnd : Nat) :
    totalDurationMs (c.removeSpan remStart remEnd) ≤ c.durationMs := by
  unfold Clip.removeSpan
  split
  · simp [totalDurationMs]
  · rename_i hnot
    rw [totalDurationMs_append]
    split <;> split <;> simp [totalDurationMs, Clip.durationMs] <;> omega

/-- An exact interior removal reduces duration by exactly `remEnd - remStart`. -/
theorem removeSpan_interior_duration (c : Clip) (remStart remEnd : Nat)
    (h1 : c.srcStartMs < remStart) (h2 : remStart < remEnd) (h3 : remEnd < c.srcEndMs) :
    totalDurationMs (c.removeSpan remStart remEnd) = c.durationMs - (remEnd - remStart) := by
  unfold Clip.removeSpan
  have hcond : ¬ (remEnd ≤ c.srcStartMs ∨ c.srcEndMs ≤ remStart ∨ remEnd ≤ remStart) := by omega
  simp [hcond, h1, h3, totalDurationMs, Clip.durationMs]
  omega

/-- Result of mapping an edited timeline playback timestamp back to source media. -/
structure SourceFrameRef where
  clipIndex : Nat
  sourceId : String
  sourceTimeMs : Nat
  deriving DecidableEq, Repr

/-- Maps an edited timeline timestamp `tMs` back to `(clipIndex, sourceId, sourceTimeMs)`
    so frame annotations drawn in the web UI target the exact source frame. -/
def mapToSourceAux (idx : Nat) : Timeline → Nat → Option SourceFrameRef
  | [], _ => none
  | c :: cs, tMs =>
    if tMs < c.durationMs then
      some { clipIndex := idx, sourceId := c.sourceId, sourceTimeMs := c.srcStartMs + tMs }
    else
      mapToSourceAux (idx + 1) cs (tMs - c.durationMs)

def mapToSource (tl : Timeline) (tMs : Nat) : Option SourceFrameRef :=
  mapToSourceAux 0 tl tMs

/-- For any timestamp strictly within a well-formed timeline's duration, `mapToSource`
    succeeds and points strictly inside a valid source asset's bounds. -/
theorem mapToSourceAux_in_bounds {assets : AssetDurations} {tl : Timeline} {idx tMs : Nat}
    (hwf : WellFormed assets tl)
    (ht : tMs < totalDurationMs tl) :
    ∃ ref dur,
      mapToSourceAux idx tl tMs = some ref ∧
      assets ref.sourceId = some dur ∧
      ref.sourceTimeMs < dur := by
  induction tl generalizing idx tMs with
  | nil =>
    simp [totalDurationMs] at ht
  | cons c cs ih =>
    unfold mapToSourceAux
    by_cases hlt : tMs < c.durationMs
    · simp only [hlt, ↓reduceIte]
      have hcwf : c.WellFormed assets := hwf c (List.mem_cons_self ..)
      rcases hcwf with ⟨dur, hasset, _, hle⟩
      refine ⟨{ clipIndex := idx, sourceId := c.sourceId, sourceTimeMs := c.srcStartMs + tMs },
              dur, rfl, hasset, ?_⟩
      unfold Clip.durationMs at hlt
      dsimp only
      omega
    · simp only [hlt, ↓reduceIte]
      have hcswf : WellFormed assets cs := fun x hx => hwf x (List.mem_cons_of_mem c hx)
      have ht' : tMs - c.durationMs < totalDurationMs cs := by
        simp [totalDurationMs] at ht
        omega
      exact ih hcswf ht'

theorem mapToSource_in_bounds {assets : AssetDurations} {tl : Timeline} {tMs : Nat}
    (hwf : WellFormed assets tl)
    (ht : tMs < totalDurationMs tl) :
    ∃ ref dur,
      mapToSource tl tMs = some ref ∧
      assets ref.sourceId = some dur ∧
      ref.sourceTimeMs < dur :=
  mapToSourceAux_in_bounds hwf ht

/-- Replace clip at `idx` with `replacement` clips (used for trim, split, removeSpan). -/
def replaceAt : Nat → Timeline → List Clip → Option Timeline
  | _, [], _ => none
  | 0, _ :: cs, repl => some (repl ++ cs)
  | n + 1, c :: cs, repl =>
    match replaceAt n cs repl with
    | some cs' => some (c :: cs')
    | none => none

/-- Replacing a clip in a well-formed timeline with well-formed clips preserves well-formedness. -/
theorem replaceAt_preserves_wf {assets : AssetDurations} {idx : Nat} {tl tl' : Timeline}
    {repl : List Clip}
    (hwf : WellFormed assets tl)
    (hrepl : WellFormed assets repl)
    (hrep : replaceAt idx tl repl = some tl') :
    WellFormed assets tl' := by
  induction idx generalizing tl tl' with
  | zero =>
    cases tl with
    | nil => simp [replaceAt] at hrep
    | cons c cs =>
      simp only [replaceAt, Option.some.injEq] at hrep
      subst hrep
      intro x hx
      simp only [List.mem_append] at hx
      rcases hx with h1 | h2
      · exact hrepl x h1
      · exact hwf x (List.mem_cons_of_mem c h2)
  | succ n ih =>
    cases tl with
    | nil => simp [replaceAt] at hrep
    | cons c cs =>
      simp only [replaceAt] at hrep
      cases hsub : replaceAt n cs repl with
      | none => simp [hsub] at hrep
      | some cs' =>
        simp only [hsub, Option.some.injEq] at hrep
        subst hrep
        have hcswf : WellFormed assets cs := fun x hx => hwf x (List.mem_cons_of_mem c hx)
        have hcs'wf : WellFormed assets cs' := ih hcswf hsub
        intro x hx
        rcases List.mem_cons.mp hx with rfl | hmem
        · exact hwf x (List.mem_cons_self ..)
        · exact hcs'wf x hmem

end Timeline

/-- Non-destructive undo/redo history stack for a project take. -/
structure HistoryStack where
  past : List Timeline
  present : Timeline
  future : List Timeline
  deriving DecidableEq, Repr

namespace HistoryStack

def init (tl : Timeline) : HistoryStack :=
  { past := [], present := tl, future := [] }

def commit (h : HistoryStack) (next : Timeline) : HistoryStack :=
  { past := h.present :: h.past, present := next, future := [] }

def undo (h : HistoryStack) : HistoryStack :=
  match h.past with
  | [] => h
  | prev :: rest => { past := rest, present := prev, future := h.present :: h.future }

def redo (h : HistoryStack) : HistoryStack :=
  match h.future with
  | [] => h
  | next :: rest => { past := h.present :: h.past, present := next, future := rest }

/-- Every state in the history stack is well-formed. -/
def WellFormed (assets : AssetDurations) (h : HistoryStack) : Prop :=
  Timeline.WellFormed assets h.present ∧
  (∀ tl ∈ h.past, Timeline.WellFormed assets tl) ∧
  (∀ tl ∈ h.future, Timeline.WellFormed assets tl)

/-- Undoing immediately after a commit restores the previous present timeline. -/
theorem undo_commit_present (h : HistoryStack) (next : Timeline) :
    (h.commit next).undo.present = h.present := rfl

/-- Redoing immediately after a commit+undo restores the committed timeline. -/
theorem redo_undo_commit_present (h : HistoryStack) (next : Timeline) :
    (h.commit next).undo.redo.present = next := rfl

/-- Committing a well-formed timeline preserves history well-formedness. -/
theorem commit_preserves_wf {assets : AssetDurations} {h : HistoryStack} {next : Timeline}
    (hwf : h.WellFormed assets) (hnext : Timeline.WellFormed assets next) :
    (h.commit next).WellFormed assets := by
  rcases hwf with ⟨hp, hpast, _⟩
  refine ⟨hnext, ?_, ?_⟩
  · intro tl hmem
    rcases List.mem_cons.mp hmem with rfl | hrest
    · exact hp
    · exact hpast tl hrest
  · intro _ hmem
    simp [commit] at hmem

/-- Undo preserves history well-formedness. -/
theorem undo_preserves_wf {assets : AssetDurations} {h : HistoryStack}
    (hwf : h.WellFormed assets) :
    h.undo.WellFormed assets := by
  rcases h with ⟨past, present, future⟩
  rcases hwf with ⟨hp, hpast, hfut⟩
  cases past with
  | nil =>
    exact ⟨hp, hpast, hfut⟩
  | cons prev rest =>
    refine ⟨hpast prev (List.mem_cons_self ..), ?_, ?_⟩
    · intro tl hmem
      exact hpast tl (List.mem_cons_of_mem prev hmem)
    · intro tl hmem
      rcases List.mem_cons.mp hmem with rfl | hrest
      · exact hp
      · exact hfut tl hrest

/-- Redo preserves history well-formedness. -/
theorem redo_preserves_wf {assets : AssetDurations} {h : HistoryStack}
    (hwf : h.WellFormed assets) :
    h.redo.WellFormed assets := by
  rcases h with ⟨past, present, future⟩
  rcases hwf with ⟨hp, hpast, hfut⟩
  cases future with
  | nil =>
    exact ⟨hp, hpast, hfut⟩
  | cons next rest =>
    refine ⟨hfut next (List.mem_cons_self ..), ?_, ?_⟩
    · intro tl hmem
      rcases List.mem_cons.mp hmem with rfl | hrest
      · exact hp
      · exact hpast tl hrest
    · intro tl hmem
      exact hfut tl (List.mem_cons_of_mem next hmem)

end HistoryStack

end HeadlessSpec.Edl
