import ProofOfEngagement

namespace ProofOfEngagement.Stream

open Lean

structure Cursor where
  position : Nat
  digest : String
  deriving FromJson, ToJson, DecidableEq

/-- The reader computes the digest and verifies both signatures over the same
    frame with independently pinned keys. Only the results enter this model. -/
structure Frame where
  position : Nat
  previous : String
  digest : String
  ed25519 : Bool
  mlDsa : Bool
  deriving FromJson

/-- This is a proposed cursor. The reader persists it after processing the contents. -/
def admit (cursor : Cursor) (frame : Frame) : Option Cursor :=
  if frame.ed25519 = true ∧ frame.mlDsa = true ∧
      frame.position = cursor.position + 1 ∧ frame.previous = cursor.digest then
    some ⟨frame.position, frame.digest⟩
  else none

theorem admit_iff :
    admit cursor frame = some next ↔
      frame.ed25519 = true ∧ frame.mlDsa = true ∧
      frame.position = cursor.position + 1 ∧ frame.previous = cursor.digest ∧
      next = ⟨frame.position, frame.digest⟩ := by
  rw [eq_comm (a := next)]
  simp [admit, and_assoc]

theorem no_replay (old : frame.position ≤ cursor.position) :
    admit cursor frame = none := by
  have wrong : frame.position ≠ cursor.position + 1 := by omega
  simp [admit, wrong]

theorem no_skip (gap : cursor.position + 1 < frame.position) :
    admit cursor frame = none := by
  simp [admit, Nat.ne_of_gt gap]

/-- The award ledger commits first. Before an update, its checkpoint must
    match the reader or the exact frame previously committed before a crash. -/
def canAdvance (cursor next ledger : Cursor) : Bool :=
  decide (next.position = cursor.position + 1 ∧ (ledger = cursor ∨ ledger = next))

theorem canAdvance_iff :
    canAdvance cursor next ledger = true ↔
      next.position = cursor.position + 1 ∧ (ledger = cursor ∨ ledger = next) := by
  simp [canAdvance]

theorem checkpoint_digest_mismatch (cursor next ledger : Cursor)
    (mismatch : (ledger.position = cursor.position ∧ ledger.digest ≠ cursor.digest) ∨
      (ledger.position = next.position ∧ ledger.digest ≠ next.digest)) :
    canAdvance cursor next ledger = false := by
  apply Bool.eq_false_iff.mpr
  intro allowed
  obtain ⟨step, rfl | rfl⟩ := canAdvance_iff.mp allowed
  all_goals
    simp at mismatch
    omega

theorem checkpoint_out_of_range (cursor next ledger : Cursor)
    (outside : ledger.position < cursor.position ∨ cursor.position + 1 < ledger.position) :
    canAdvance cursor next ledger = false := by
  apply Bool.eq_false_iff.mpr
  intro allowed
  obtain ⟨step, rfl | rfl⟩ := canAdvance_iff.mp allowed <;> omega

theorem checkpoint_retry_allowed (accepted : admit cursor frame = some next) :
    canAdvance cursor next cursor = true ∧ canAdvance cursor next next = true := by
  obtain ⟨_, _, step, _, rfl⟩ := admit_iff.mp accepted
  simp [canAdvance_iff, step]

inductive Progress where
  | caught_up
  | behind
  | retry_required
  | diverged
  deriving ToJson

/-- Monitoring compares keyed checkpoint tags. At unequal positions the tags
    cannot establish a shared history. Only delivery can verify the next link. -/
def classifyProgress (source reader ledger : Cursor) : Progress :=
  if ledger = reader then
    if source = reader then .caught_up
    else if source.position > reader.position then .behind
    else .diverged
  else if ledger.position = reader.position + 1 ∧
      (source.position > ledger.position ∨ source = ledger) then .retry_required
  else .diverged

theorem progress_caught_up_iff :
    classifyProgress source reader ledger = .caught_up ↔
      source = reader ∧ ledger = reader := by
  unfold classifyProgress
  grind

theorem progress_behind_iff :
    classifyProgress source reader ledger = .behind ↔
      ledger = reader ∧ source.position > reader.position := by
  unfold classifyProgress
  grind

theorem progress_retry_required_iff :
    classifyProgress source reader ledger = .retry_required ↔
      ledger.position = reader.position + 1 ∧ (source.position > ledger.position ∨ source = ledger) := by
  unfold classifyProgress
  grind

theorem progress_source_ledger_conflict (source reader ledger : Cursor)
    (same : source.position = ledger.position) (conflict : source.digest ≠ ledger.digest) :
    classifyProgress source reader ledger = .diverged := by
  unfold classifyProgress
  grind

theorem progress_reader_ahead (source reader ledger : Cursor)
    (ahead : reader.position > source.position) :
    classifyProgress source reader ledger = .diverged := by
  unfold classifyProgress
  grind

/-- Inclusive last removable position. Frames start at one, so zero removes
    nothing. All three checkpoints must agree on both position and digest. -/
def retentionCutoff (source reader ledger : Cursor) (keep : Nat) : Nat :=
  if source = reader ∧ source = ledger ∧ 0 < keep then source.position - keep else 0

theorem retention_mismatch (mismatch : source ≠ reader ∨ source ≠ ledger) :
    retentionCutoff source reader ledger keep = 0 := by
  rcases mismatch with h | h <;> simp [retentionCutoff, h]

theorem retention_zero_disabled :
    retentionCutoff source reader ledger 0 = 0 := by
  simp [retentionCutoff]

theorem retention_synchronized (cursor : Cursor) (window : 0 < keep) :
    retentionCutoff cursor cursor cursor keep + min keep cursor.position = cursor.position := by
  rw [retentionCutoff, ite_eq_left ⟨rfl, rfl, window⟩]
  omega

theorem retention_positive_safe (positive : 0 < retentionCutoff source reader ledger keep) :
    source = reader ∧ source = ledger ∧ 0 < keep ∧
    retentionCutoff source reader ledger keep < reader.position ∧
    retentionCutoff source reader ledger keep + keep = ledger.position := by
  by_cases ok : source = reader ∧ source = ledger ∧ 0 < keep
  · rw [retentionCutoff, ite_eq_left ok] at positive ⊢
    obtain ⟨rfl, rfl, window⟩ := ok
    exact ⟨rfl, rfl, window, by omega, by omega⟩
  · simp [retentionCutoff, ok] at positive

/-- Try redundant copies of a single position. Unavailable paths supply no
    candidate. The first successful admission ends the search. -/
def resume (cursor : Cursor) : List Frame → Cursor
  | [] => cursor
  | frame :: rest =>
    match admit cursor frame with
    | some next => next
    | none => resume cursor rest

theorem rejected_preserves_cursor (attempts : List Frame)
    (failed : ∀ f ∈ attempts, admit cursor f = none) :
    resume cursor attempts = cursor := by
  induction attempts with
  | nil => rfl
  | cons f rest ih =>
    simp only [List.forall_mem_cons] at failed
    simp [resume, failed.1, ih failed.2]

/-- An alternate carrying the same admitted frame gives the same next cursor
    after any number of rejected copies, regardless of later responses. -/
theorem alternate_recovers (failedPaths later : List Frame)
    (failed : ∀ f ∈ failedPaths, admit cursor f = none)
    (accepted : admit cursor frame = some next) :
    resume cursor (failedPaths ++ frame :: later) = next := by
  induction failedPaths with
  | nil => simp [resume, accepted]
  | cons f rest ih =>
    simp only [List.forall_mem_cons] at failed
    simp [resume, failed.1, ih failed.2]

/-- A real receipt was awarded, then the process died before saving the cursor.
    Given the committed ledger and the same authenticated receipt and fingerprint,
    failover recovers the saved outcome even after expiry. Once checkpointed, the
    same frame is stale. The linkage between frame and decrypted receipt is external. -/
theorem crash_retry (failedPaths later : List Frame)
    (failed : ∀ f ∈ failedPaths, admit cursor f = none)
    (accepted : admit cursor frame = some next)
    (committed : redeem valid receipt expected fingerprint outcome ledger =
      (.awarded, afterCommit)) (retryTime : Nat) (newOutcome : String) :
    resume cursor (failedPaths ++ frame :: later) = next ∧
    canAdvance cursor next next = true ∧
    redeem valid receipt {expected with now := retryTime} fingerprint newOutcome afterCommit =
      (.retry outcome, afterCommit) ∧
    admit next frame = none := by
  refine ⟨alternate_recovers failedPaths later failed accepted,
    (checkpoint_retry_allowed accepted).2, ?_, ?_⟩
  · have awarded := congrArg Prod.fst committed
    have rows := congrArg Prod.snd committed
    rw [award_records_claim awarded] at rows
    let stored : StoredAward := ⟨claim receipt fingerprint, outcome⟩
    have saved : afterCommit = stored :: ledger := rows.symm
    have auth : contextError valid receipt expected = none := by
      cases h : contextError valid receipt expected with
      | none => rfl
      | some reason => simp [redeem, redemptionDecision, h] at awarded
    apply committed_exact_replay stored (by simp [saved]) auth rfl _ retryTime
    intro prior member same
    rw [saved, List.mem_cons] at member
    exact member.resolve_right fun old => existing_event_blocks_award prior old same awarded
  · obtain ⟨_, _, _, _, rfl⟩ := admit_iff.mp accepted
    exact no_replay (Nat.le_refl _)

end ProofOfEngagement.Stream
