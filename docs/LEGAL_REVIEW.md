# HarbourOS — Statutory & Legal Compliance Review (`docs/LEGAL_REVIEW.md`)

**Statute Authority:** Kerala Fish Auctioning, Marketing and Maintenance of Quality Act, 2021 (Act 16 of 2021)  
**Backend Source of Truth:** Go backend (`backend/internal/...`) + PostgreSQL 16 migrations (`db/migrations/001_harbouros_schema.sql` through `028_operator_access_grants.sql`).

> Any item marked `NEEDS COUNSEL CONFIRMATION` is **not** confirmed legal advice and requires written sign-off from the harbour's / state fisheries counsel before production go-live.

---

## 1. Canonical Statutory Section Mapping (Go Backend)

Shared frontend/display constants live in `src/shared/contracts/statute.ts` (`ACT_16_2021_CITATIONS`). Runtime enforcement lives exclusively in the Go backend and PostgreSQL constraints below.

| Statutory Key | Citation | Intended Legal Rule | Go Backend & DB Enforcement Point |
| :--- | :--- | :--- | :--- |
| `SOCIETY_DEPUTED_AUCTIONEER` | **Act 16/2021 s.4(8)** | Vessel with an active Fisheries Co-op Society loan must be auctioned by a society-deputed auctioneer. | `auction.Service.AllocateLot` (`backend/internal/modules/auction/service.go`) verifies society match against `harbour.vessels.loan_coop_society_id` and `harbour.auctioneer_licences.deputed_by_society_id`. |
| `AUCTIONEER_LICENCE_TERM` | **Act 16/2021 s.5** | Auctioneer licence validity cannot exceed 1 year. | `masterdata.Service.CreateAuctioneerLicence` (`backend/internal/modules/masterdata/service.go:425`) and CSV dry-run validator (`backend/internal/httpserver/frontend_helpers.go`). |
| `HARBOUR_COMMISSION_SPLIT` | **Act 16/2021 s.10(1)** *(`NEEDS COUNSEL CONFIRMATION`: s.4(4)/s.4(5) vs s.10(1))* | Harbour/landing-centre commission capped at **5% (500 bps)**, split **20% Auctioneer / 20% HMS / 40% Fisher Annual Bonus / 20% Co-op Societies**. | `core.commission_policies` (`CHECK (commission_bps <= 500)`) and `backend/internal/domain/settlement/`. |
| `HMS_DIRECT_TAKEOVER` | **Act 16/2021 s.10(1) Proviso** *(`NEEDS COUNSEL CONFIRMATION`)* | Where licensed auctioneers are unavailable, HMS conducts auction directly (`auctioneer_share_bps = 0`, share defaults to HMS). | `HMS_DIRECT_TAKEOVER` mode in `backend/internal/domain/settlement/` (`0 / 4000 / 4000 / 2000 bps`). |
| `MARKET_COMMISSION_SPLIT` | **Act 16/2021 s.14(1)** *(`NEEDS COUNSEL CONFIRMATION`: s.4(5)(b) vs s.14(1))* | Fish Market (MMS) commission capped at **5% (500 bps)**, split **20% Auctioneer / 20% MMS / 30% Fisher Annual Bonus / 30% Co-op Societies**. | `KERALA_MARKET` preset in `core.commission_policies` (`2000 / 2000 / 3000 / 3000 bps`). |
| `FLOOR_PRICE_PUBLICATION` | **Act 16/2021 s.19(1)** | Published species-wise basic floor prices. | `harbour.species.floor_price_paise_per_kg` + per-tenant `core.tenants.floor_enforcement` (`BLOCK` / `WARN`, default `WARN`). |
| `COOP_PROCUREMENT_ZERO_COMMISSION` | **Act 16/2021 s.19(2)** *(`NEEDS COUNSEL CONFIRMATION`)* | Co-operative procurement at basic price with **0%** auction commission. | `COOP_PROCUREMENT` mode in `backend/internal/domain/settlement/`. |
| `QUALITY_HYGIENE_INSPECTION` | **Act 16/2021 s.21** | Catch must pass quality/hygiene inspection before auction; unfit catch blocked. | `lots.Service.WeighLot` inserts `WEIGHED_PENDING_INSPECTION`; `lots.Service.InspectLot` (`backend/internal/modules/lots/service.go:186`) transitions to `OPEN_FOR_AUCTION` or `BLOCKED_UNFIT` with separation of duties. |
| `STATUTORY_AUCTION_RETURNS` | **Act 16/2021 s.22** *(`NEEDS COUNSEL CONFIRMATION` on exact Annexure form)* | Periodic auctioneer return of catch weight, species, hammer price, commission, and net payable. | `GET /api/v1/reports/statutory-apportionment` (`backend/internal/httpserver/frontend_helpers.go:457`, JSON & CSV). Note: legacy `/api/v1/exports/section22.csv` no longer exists. |
| `NO_ILLEGAL_DEDUCTIONS` | **Act 16/2021 s.23** | Prohibits unauthorized deductions from fisherman settlements. | Commercial Mode A (`FIXED_SAAS_ONLY`) is the default; Modes B & C are blocked in DB without `legal_signoff_ref` and `legal_signoff_date`. |

---

## 2. Commercial Modes A / B / C (Exact Implementation)

Defined in `core.commission_policies` (`db/migrations/001_harbouros_schema.sql`) and `backend/internal/domain/settlement/`:

| Mode | Enum Value | How Platform Revenue Works | Dockside GST | Guardrail |
| :--- | :--- | :--- | :--- | :--- |
| **Mode A (Default)** | `FIXED_SAAS_ONLY` | Flat off-ledger institutional SaaS subscription billed via `core.saas_invoices`. Zero deduction from hammer proceeds or the 5% statutory commission. | `0` paise in dockside ledger. | Active by default for all provisioned tenants. |
| **Mode B** | `INSTITUTIONAL_TECH_SHARE` | 20% of institutional shares (HMS 20% + Co-op 20% = 200 bps of GTV) -> **40 bps (0.40% of GTV)** `harbouros_revenue_paise`. Auctioneer (100 bps) and Fisher Bonus (200 bps) remain untouched. | `0` paise (`OPEN-03`). | **Blocked** at DB `CHECK` constraint unless `legal_signoff_ref` and `legal_signoff_date` are populated (`OPEN-02` / `OPEN-18`). |
| **Mode C** | `HYBRID` | Institutional share **plus** optional buyer-side service fee (`buyer_fee_bps`, e.g., 100 bps) charged to the buyer on top of hammer price. | `gst_rate_bps` (18% configurable) applies **only** to buyer service fee (`OPEN-03`). | **Blocked** at DB `CHECK` constraint unless `legal_signoff_ref` and `legal_signoff_date` are populated (`OPEN-02` / `OPEN-18`). |

> **Important Backend Note:** `POST /api/v1/policies` in `backend/internal/httpserver/frontend_routes.go:2368` is currently a stub returning `{tenantId, status: "ACTIVE"}` without inserting new commission policies. Policy changes must currently be made via governed DB migration / `harbour_owner` release until full policy-creation API is implemented (tracked under "Not in v1.0").

---

## 3. Complete Open Items Register (`OPEN-01` – `OPEN-20`)

Consolidates **every** `OPEN-xx` identifier referenced anywhere in the repository (`docs/DECISIONS.md`, `docs/PRODUCTION_PROMPT.md`, `SECURITY.md`, `LICENSE`, `src/shared/domain/split.ts`).

| ID | Topic | Owner | Status / Safe Default Today |
| :--- | :--- | :--- | :--- |
| `OPEN-01` | Section 19 basic price publication & enforcement mode | Legal / HMS | Configurable `BLOCK \| WARN` per tenant; default `WARN`. |
| `OPEN-02` | Commercial Mode B / Mode C legal sign-off under s.10(1), s.14(1), s.23 | Legal Counsel | Default `FIXED_SAAS_ONLY` (Mode A); Modes B/C locked by DB constraint. |
| `OPEN-03` | GST applicability on statutory commission vs buyer service fee | Tax Counsel | `0` GST in Modes A/B; configurable `gst_rate_bps` on buyer fee in Mode C. |
| `OPEN-04` | Redistribution of auctioneer 20% share under s.10(1) Proviso (`HMS_DIRECT_TAKEOVER`) | Legal / Fisheries Dept. | Defaults to HMS (`0 / 4000 / 4000 / 2000 bps`). |
| `OPEN-05` | Commission & fee rules on s.19(2) `COOP_PROCUREMENT` | Legal / Matsyafed | `0` auction commission; 100% credited to fisherman. |
| `OPEN-06` | Official Gazette Malayalam terminology for statutory headers | Translator / HMS | Marked `// NEEDS-NATIVE-REVIEW` in `src/web/i18n/ml.json`. |
| `OPEN-07` | Production SMS/WhatsApp provider, sender ID & DLT template approval in India | Ops | `SMS_PROVIDER` checked by `config.Parse` (`console`/`noop` rejected in production). |
| `OPEN-08` | Bank settlement rails (NEFT/IMPS/UPI nodal escrow) & payout CSV formats | Banking Partner | Ledger supports CSV export + UTR reconciliation (`GENERATED_CSV -> RECONCILED_UTR`). |
| `OPEN-09` | Offline dockside operation & conflict resolution policy | Engineering / Field Ops | Weighing queue persisted locally with HMAC QR check on sync. |
| `OPEN-10` | Exact Annexure column layout for Section 22 auctioneer return | Legal / HMS | Uses `GET /api/v1/reports/statutory-apportionment`; `NEEDS COUNSEL CONFIRMATION`. |
| `OPEN-11` | Multi-currency support on export buyer invoices | Product | Domestic ledger strictly integer `INR` paise. |
| `OPEN-12` | Statutory ledger & audit retention period | Legal / Ops | Append-only tables with zero `DELETE` path; 7+ year retention assumed. |
| `OPEN-13` | Production hosting target (Cloud Run / Fly / VPS) & region | Infra / Ops | Deploy manifests provided for Cloud Run & Kubernetes (`deploy/`). |
| `OPEN-14` | Managed production PostgreSQL (PITR enabled, backup ownership) | Infra / Ops | Requires PG16 with `harbour_owner`, `harbour_platform`, `harbour_app` roles (`docs/DB.md`). |
| `OPEN-15` | Production domain name, TLS certificate & email sender domain | Infra / Ops | Pending launch decision (`SECURITY.md` notes security contact TBD). |
| `OPEN-16` | Software licence / IP ownership notice | Legal / Owner | Placeholder tracked in `LICENSE`. |
| `OPEN-17` | Launch scope: offline-capable v1 vs online-only pilot | Product / Field Ops | Pending pilot decision. |
| `OPEN-18` | Consolidated legal opinion on s.4(6) transaction-linked fees, GST & privacy/terms text | Legal Counsel | Merges `OPEN-02`, `OPEN-03`, `OPEN-12` before enabling Modes B/C or public terms. |
| `OPEN-19` | Pilot harbour selection, exact bank file spec, scale & printer hardware models | Field Ops | Pending pilot harbour MOU. |
| `OPEN-20` | Architecture confirmation (Go backend production runtime vs legacy Node gateway) | Technical Owner | Go single-binary production server implemented (`Dockerfile`, `backend/cmd/api`). |

---

## 4. Operator Access & Vendor Independence Statement

HarbourOS enforces tenant-approved, time-boxed operator access grants (`core.access_grants`, max 60 minutes, step-up OTP by same-tenant `HARBOUR_ADMIN`, immediate revoke, **no break-glass**). Full threat model and customer-facing legal statement: `docs/OPERATOR_ACCESS.md`.
