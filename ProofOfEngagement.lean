import Lean

namespace ProofOfEngagement

open Lean

structure Receipt where
  version : Nat
  domain : String
  issuerId : String
  keyId : String
  campaign : String
  audience : String
  policyDigest : String
  subject : String
  eventId : String
  issuedAt : Nat
  expiresAt : Nat
  evidenceDigest : String
  deriving FromJson

structure Expected where
  issuerId : String
  campaign : String
  audience : String
  policyDigest : String
  now : Nat
  deriving FromJson

structure Award where
  issuerId : String
  campaign : String
  eventId : String
  subject : String
  fingerprint : String
  deriving FromJson, Repr, DecidableEq

structure StoredAward where
  award : Award
  outcome : String
  deriving FromJson, Repr, DecidableEq

inductive Decision where
  | verified
  | awarded
  | retry (outcome : String)
  | rejected (reason : String)
  deriving Repr, DecidableEq

def Decision.toJson : Decision → Json
  | .verified => Json.mkObj [("status", .str "verified")]
  | .awarded => Json.mkObj [("status", .str "awarded")]
  | .retry outcome => Json.mkObj [("status", .str "retry"), ("outcome", .str outcome)]
  | .rejected reason => Json.mkObj [("status", .str "rejected"), ("reason", .str reason)]

def contextError (signatureValid : Bool) (receipt : Receipt) (expected : Expected) :
    Option String :=
  if !signatureValid then some "invalid_signature"
  else if receipt.version != 1 || receipt.domain != "foundra.proof-of-engagement.sdk-trial" then
    some "unsupported_receipt"
  else if receipt.issuerId != expected.issuerId then some "wrong_issuer"
  else if receipt.campaign != expected.campaign then some "wrong_campaign"
  else if receipt.audience != expected.audience then some "wrong_audience"
  else if receipt.policyDigest != expected.policyDigest then some "wrong_policy"
  else none

def timeError (receipt : Receipt) (now : Nat) : Option String :=
  if receipt.expiresAt ≤ receipt.issuedAt then some "invalid_time_window"
  else if now < receipt.issuedAt then some "not_yet_valid"
  else if receipt.expiresAt ≤ now then some "expired"
  else none

def verify (signatureValid : Bool) (receipt : Receipt) (expected : Expected) : Decision :=
  match contextError signatureValid receipt expected with
  | some reason => .rejected reason
  | none =>
    match timeError receipt expected.now with
    | some reason => .rejected reason
    | none => .verified

def claim (receipt : Receipt) (fingerprint : String) : Award where
  issuerId := receipt.issuerId
  campaign := receipt.campaign
  eventId := receipt.eventId
  subject := receipt.subject
  fingerprint := fingerprint

def sameEvent (candidate : Award) (prior : StoredAward) : Bool :=
  candidate.issuerId == prior.award.issuerId && candidate.campaign == prior.award.campaign &&
    candidate.eventId == prior.award.eventId

def sameSubject (candidate : Award) (prior : StoredAward) : Bool :=
  candidate.campaign == prior.award.campaign && candidate.subject == prior.award.subject

def redemptionDecision (signatureValid : Bool) (receipt : Receipt) (expected : Expected)
    (fingerprint : String) (awards : List StoredAward) : Decision :=
  let candidate := claim receipt fingerprint
  match contextError signatureValid receipt expected with
  | some reason => .rejected reason
  | none =>
    match awards.find? (sameEvent candidate) with
    | some previous =>
      if previous.award = candidate then .retry previous.outcome else .rejected "event_already_awarded"
    | none =>
      if awards.any (sameSubject candidate) then .rejected "subject_already_awarded"
      else
        match timeError receipt expected.now with
        | some reason => .rejected reason
        | none => .awarded

/-- SQLite persists the appended award and its response in one writer transaction. -/
def redeem (signatureValid : Bool) (receipt : Receipt) (expected : Expected)
    (fingerprint newOutcome : String) (awards : List StoredAward) : Decision × List StoredAward :=
  let decision := redemptionDecision signatureValid receipt expected fingerprint awards
  let after := if decision = .awarded then ⟨claim receipt fingerprint, newOutcome⟩ :: awards else awards
  (decision, after)

theorem rejected_preserves_state
    (h : (redeem valid receipt expected fingerprint newOutcome awards).1 = .rejected reason) :
    (redeem valid receipt expected fingerprint newOutcome awards).2 = awards := by
  simp only [redeem] at h ⊢
  simp [h]

theorem retry_preserves_state
    (h : (redeem valid receipt expected fingerprint newOutcome awards).1 = .retry outcome) :
    (redeem valid receipt expected fingerprint newOutcome awards).2 = awards := by
  simp only [redeem] at h ⊢
  simp [h]

theorem award_records_claim
    (h : (redeem valid receipt expected fingerprint newOutcome awards).1 = .awarded) :
    (redeem valid receipt expected fingerprint newOutcome awards).2 =
      ⟨claim receipt fingerprint, newOutcome⟩ :: awards := by
  simp only [redeem] at h ⊢
  simp [h]

theorem existing_event_blocks_award (prior : StoredAward) (member : prior ∈ awards)
    (same : sameEvent (claim receipt fingerprint) prior = true) :
    (redeem valid receipt expected fingerprint newOutcome awards).1 ≠ .awarded := by
  have found : awards.find? (sameEvent (claim receipt fingerprint)) ≠ none := by
    intro missing
    have different := List.find?_eq_none.mp missing prior member
    simp [same] at different
  simp only [redeem, redemptionDecision]
  cases contextError valid receipt expected with
  | some reason => simp
  | none =>
    cases lookup : awards.find? (sameEvent (claim receipt fingerprint)) with
    | none => exact (found lookup).elim
    | some _ =>
      simp only
      split <;> simp

theorem existing_subject_blocks_award (prior : StoredAward) (member : prior ∈ awards)
    (same : sameSubject (claim receipt fingerprint) prior = true) :
    (redeem valid receipt expected fingerprint newOutcome awards).1 ≠ .awarded := by
  have found : awards.any (sameSubject (claim receipt fingerprint)) = true :=
    List.any_eq_true.mpr ⟨prior, member, same⟩
  simp only [redeem, redemptionDecision]
  cases contextError valid receipt expected with
  | some reason => simp
  | none =>
    cases awards.find? (sameEvent (claim receipt fingerprint)) with
    | none => simp [found]
    | some _ =>
      simp only
      split <;> simp

private theorem find_event_eq_some {awards : List StoredAward} (row : StoredAward)
    (member : row ∈ awards)
    (matchesEvent : sameEvent candidate row = true)
    (unique : ∀ other, other ∈ awards → sameEvent candidate other = true → other = row) :
    awards.find? (sameEvent candidate) = some row := by
  cases lookup : awards.find? (sameEvent candidate) with
  | none => exact (List.find?_eq_none.mp lookup row member matchesEvent).elim
  | some other =>
    exact congrArg some
      (unique other (List.mem_of_find?_eq_some lookup) (List.find?_some lookup))

/-- An authenticated retry returns the committed response verbatim at any clock time. -/
theorem committed_exact_replay
    (stored : StoredAward) (member : stored ∈ ledger)
    (authenticated : contextError valid receipt expected = none)
    (sameClaim : stored.award = claim receipt fingerprint)
    (uniqueEvent : ∀ other, other ∈ ledger →
      sameEvent (claim receipt fingerprint) other = true → other = stored)
    (retryTime : Nat) :
    redeem valid receipt {expected with now := retryTime} fingerprint newOutcome ledger =
      (.retry stored.outcome, ledger) := by
  have authenticatedAtRetry : contextError valid receipt {expected with now := retryTime} = none :=
    authenticated
  have storedMatches : sameEvent (claim receipt fingerprint) stored = true := by
    simp [sameEvent, sameClaim]
  have lookup := find_event_eq_some stored member storedMatches uniqueEvent
  simp [redeem, redemptionDecision, authenticatedAtRetry, lookup, sameClaim]

/-- The writer needs only the rows matching either unique key. SQLite may return them in any order. -/
theorem matching_rows_preserve_redemption_decision
    (valid : Bool) (receipt : Receipt) (expected : Expected) (fingerprint newOutcome : String)
    (selected ledger : List StoredAward) :
    let candidate := claim receipt fingerprint
    (∀ row, (sameEvent candidate row = true ∨ sameSubject candidate row = true) →
      (row ∈ selected ↔ row ∈ ledger)) →
    (∀ {left right}, left ∈ ledger → right ∈ ledger →
      sameEvent candidate left = true → sameEvent candidate right = true → left = right) →
    (redeem valid receipt expected fingerprint newOutcome selected).1 =
      (redeem valid receipt expected fingerprint newOutcome ledger).1 := by
  intro candidate selectedRows uniqueEvent
  have eventMember {row : StoredAward} (matchesEvent : sameEvent candidate row = true) :
      row ∈ selected ↔ row ∈ ledger := selectedRows row (.inl matchesEvent)
  have eventLookup : selected.find? (sameEvent candidate) = ledger.find? (sameEvent candidate) := by
    cases ledgerLookup : ledger.find? (sameEvent candidate) with
    | none =>
      apply List.find?_eq_none.mpr
      intro row member matchesEvent
      exact List.find?_eq_none.mp ledgerLookup row ((eventMember matchesEvent).mp member) matchesEvent
    | some prior =>
      have priorMatches := List.find?_some ledgerLookup
      have priorSelected := (eventMember priorMatches).mpr (List.mem_of_find?_eq_some ledgerLookup)
      apply find_event_eq_some prior priorSelected priorMatches
      intro row member rowMatches
      exact uniqueEvent ((eventMember rowMatches).mp member)
        (List.mem_of_find?_eq_some ledgerLookup) rowMatches priorMatches
  have subjectLookup : selected.any (sameSubject candidate) = ledger.any (sameSubject candidate) := by
    rw [Bool.eq_iff_iff, List.any_eq_true, List.any_eq_true]
    constructor
    · rintro ⟨row, member, matchesSubject⟩
      exact ⟨row, (selectedRows row (.inr matchesSubject)).mp member, matchesSubject⟩
    · rintro ⟨row, member, matchesSubject⟩
      exact ⟨row, (selectedRows row (.inr matchesSubject)).mpr member, matchesSubject⟩
  dsimp only [candidate] at eventLookup subjectLookup
  simp only [redeem, redemptionDecision, eventLookup, subjectLookup]

end ProofOfEngagement
