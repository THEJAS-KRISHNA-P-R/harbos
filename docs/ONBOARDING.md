# HarbourOS Harbour Onboarding Runbook (`docs/ONBOARDING.md`)

End-to-end procedure from a signed Harbour Management Society (HMS) agreement to the first live auction morning.

---

## Phase 1: Legal & Commercial Prerequisites (Day 1–3)
1. Confirm signed Harbour Agreement and Data Processing Addendum referencing:
   - Commercial Mode (`FIXED_SAAS_ONLY` Mode A by default; Modes B/C require written `legal_signoff_ref` and `legal_signoff_date`).
   - Section 19 floor-price enforcement mode (`WARN` default or `BLOCK`).
   - `docs/OPERATOR_ACCESS.md` vendor-access policy (no break-glass).
2. Collect harbour profile: legal name (English + Malayalam), short code (`2–6` uppercase chars), GSTIN, state code (`32` for Kerala), timezone (`Asia/Kolkata`), and bonus release month (default `8`).
3. Collect initial `HARBOUR_ADMIN` name and E.164 phone number (`+91...`).
4. Verify SMS/WhatsApp DLT sender & template approvals are live (`OPEN-07`).

## Phase 2: Tenant Provisioning & First Admin Bootstrap (Day 4)
1. `SUPER_ADMIN` creates the tenant via `POST /api/v1/tenants` (or Platform Workspace UI).
2. **Narrow Onboarding Exception:** While the tenant has **0 active `HARBOUR_ADMIN` users**, `SUPER_ADMIN` creates the first `HARBOUR_ADMIN` via `POST /api/v1/tenants/{tenantId}/users`.
   - Confirm that immediately after this step, calling `POST /api/v1/tenants/{tenantId}/users` again without a `MASTERDATA_WRITE` grant returns `403 Forbidden`.
3. First `HARBOUR_ADMIN` signs in via SMS OTP and confirms they can see **Harbour Admin → Audit → Operator Access Grants**.
4. `HARBOUR_ADMIN` creates the remaining staff accounts (`LICENSED_AUCTIONEER`, `WEIGHING_OPERATOR`, `AUTHORIZED_INSPECTOR`, `ACCOUNTANT`) via `POST /api/v1/operators`.

## Phase 3: Masterdata CSV Dry-Run & Import (Day 5–6)
Use **Harbour Admin → Masterdata → Bulk CSV Import** (`POST /api/v1/masterdata/import/{entityType}`), which enforces formula-injection protection and returns row-level errors before committing.

**Always run `dryRun: true` first until `errors` is empty (`[]`), then commit (`dryRun: false`).**

Import in this exact dependency order:

| Order | `entityType` | Required CSV Columns | Key Validation |
| :--- | :--- | :--- | :--- |
| 1 | `species` | `code,nameEn,floorPricePaisePerKg` | Positive integer paise/kg; optional `nameMl`, `exportEligible`. |
| 2 | `fishermen` | `fullName,phoneE164` | Optional `welfareBoardNo`, `coopSocietyId` (auto-creates default society if omitted). |
| 3 | `vessels` | `registrationNo,vesselNameEn,ownerFishermanId` | Links vessel to fisherman; set `hasActiveSocietyLoan` in UI if Act 16 s.4(8) applies. |
| 4 | `buyers` | `buyerName,paddleNo` | Positive paddle number; optional `gstin`, `approvedCreditPaise`. |
| 5 | `licences` | `auctioneerUserId,licenceNo` | Optional `auctioneerName`, `validFrom`, `validUntil` (`YYYY-MM-DD`, **max 1-year validity** per Act 16 s.5), `deputedBySocietyId`. |

*(Note: Primary Co-op Societies are created individually via `POST /api/v1/masterdata/coop-societies` — CSV import for `coop-societies` is not yet wired in the Go backend handler.)*

## Phase 4: Hardware, Shadow Run & Go-Live Checklist (Day 7–10)
1. **Bank Account KYC:** Add and verify beneficiary bank accounts for HMS, Co-op Society, Auctioneer, and Fishermen via Harbour Admin → Accounting.
2. **Test SMS & Payout Export:** Send one test OTP and download one sample payout CSV in the harbour bank's required format (`OPEN-08`).
3. **Verify External Anchoring:** Confirm `harbourctl anchor-ledger` and `harbourctl verify-ledger --tenant <tenantId> --require-anchor` pass for the new tenant.
4. **Shadow Auction Day:** Run one parallel auction day alongside the harbour's existing paper register; verify `GET /api/v1/reports/statutory-apportionment` matches physical tallies to the paise.
5. **Sign-off:** `HARBOUR_ADMIN` confirms live access, staff OTP logins, and floor-price policy (`WARN`/`BLOCK`) before switching to live clearing.
