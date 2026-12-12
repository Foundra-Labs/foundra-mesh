import PrivateStream

open Lean ProofOfEngagement ProofOfEngagement.Stream

private def decideReceipt (request : Json) : Except String Json := do
  let operation ← request.getObjValAs? String "operation"
  let valid ← request.getObjValAs? Bool "signatureValid"
  let receipt ← request.getObjValAs? Receipt "receipt"
  let expected ← request.getObjValAs? Expected "expected"
  match operation with
  | "verify" => return (verify valid receipt expected).toJson
  | "redeem" =>
    let fingerprint ← request.getObjValAs? String "fingerprint"
    let outcome ← request.getObjValAs? String "newOutcome"
    let awards ← request.getObjValAs? (List StoredAward) "awards"
    return (redeem valid receipt expected fingerprint outcome awards).1.toJson
  | _ => throw "unknown receipt operation"

private structure RetentionRequest where
  source : Cursor
  reader : Cursor
  ledger : Cursor
  keep : Nat
  deriving FromJson

private def decideRequest (request : Json) : Except String Json := do
  let fields ← request.getObj?
  if fields.contains "progress" then
    if fields.size != 1 then throw "ambiguous stream policy request"
    let progress ← request.getObjVal? "progress"
    let source ← progress.getObjValAs? Cursor "source"
    let reader ← progress.getObjValAs? Cursor "reader"
    let ledger ← progress.getObjValAs? Cursor "ledger"
    return toJson (classifyProgress source reader ledger)
  if fields.contains "operation" then
    if fields.contains "cursor" || fields.contains "retention" then
      throw "ambiguous policy request"
    return ← decideReceipt request
  if fields.contains "retention" then
    if fields.size != 1 then throw "ambiguous stream policy request"
    let r ← request.getObjValAs? RetentionRequest "retention"
    return toJson (retentionCutoff r.source r.reader r.ledger r.keep)
  let cursor ← request.getObjValAs? Cursor "cursor"
  if fields.contains "frame" then
    if fields.size != 2 then
      throw "ambiguous stream policy request"
    let frame ← request.getObjValAs? Frame "frame"
    return toJson (admit cursor frame)
  if fields.size != 3 then throw "ambiguous stream policy request"
  let next ← request.getObjValAs? Cursor "next"
  let ledger ← request.getObjValAs? Cursor "ledger"
  return toJson (canAdvance cursor next ledger)

def main : IO Unit := do
  let line ← (← IO.getStdin).getLine
  let result ← IO.ofExcept (Json.parse line >>= decideRequest)
  IO.println result.compress
