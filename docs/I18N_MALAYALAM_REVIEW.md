# HarbourOS — Malayalam (`ml-IN`) Native Reviewer Checklist

All inline `TODO-REVIEW-ML` code markers have been resolved across `src/`, and automated CI (`npm run check:i18n`) enforces 100% key parity (**285 keys**) between `src/web/i18n/en.json` and `src/web/i18n/ml.json`.

Before a live coastal Kerala harbour pilot (e.g., Munambam / Neendakara / Beypore), a **native Malayalam speaker familiar with Kerala coastal fisheries and Act 16 of 2021 terminology** should review and sign off on the strings below.

---

## 1. Workspace Navigation Titles (`src/shared/contracts/rbac.ts`)

| Workspace ID | English (`titleEn`) | Draft Malayalam (`titleMl`) | Native Reviewer Notes |
| :--- | :--- | :--- | :--- |
| `weighing` | Weighing & Lots | `തൂക്കവും ലോട്ടുകളും` | Confirm local dockside preference ("ലേല ചീട്ട്" vs "ലോട്ടുകൾ") |
| `pit` | Auction Pit Pad | `ലേലത്തട്ട് ടെർമിനൽ` | Confirm whether "ലേലത്തട്ട്" is preferred over "ലേല ഹാൾ" |
| `buyer` | Buyer Clearing | `മൊത്തവ്യാപാരി പോർട്ടൽ` | Verify "മൊത്തവ്യാപാരി" vs "ലേലക്കാരൻ / വാങ്ങലുകാരൻ" |
| `fisher` | Fisher Passbook | `മത്സ്യത്തൊഴിലാളി പാസ്‌ബുക്ക്` | Verify chillu/ZWJ rendering on Android WebView + thermal print |
| `inspector` | Quality (s.21) | `ഗുണനിലവാര പരിശോധന (വകുപ്പ് 21)` | Verify Act 16 §21 Malayalam Gazette phrasing |
| `harbour` | Harbour & Ledger | `ഹാർബർ അഡ്മിൻ & അക്കൗണ്ടിംഗ്` | Confirm HMS office terminology |
| `platform` | Platform Admin | `പ്ലാറ്റ്ഫോം നിയന്ത്രണം` | Confirm Directorate of Fisheries administrative term |

---

## 2. Statutory Notices & Thermal Slips (`src/web/i18n/ml.json` — `app`, `slips`, `actions`, `status`)

| Key | English | Draft Malayalam | Review Priority |
| :--- | :--- | :--- | :--- |
| `app.statute` | Kerala Act 16 of 2021 Compliant | `2021-ലെ 16-ാം നമ്പർ കേരള നിയമപ്രകാരം അനുസൃതമായത്` | **High (Legal / Gazette)** |
| `slips.statutoryNotice` | Kerala Fish Auction Act 2021 double-entry voucher | `2021-ലെ കേരള മത്സ്യ ലേല നിയമപ്രകാരമുള്ള ഇരട്ടത്താൾ കണക്ക്` | **High (Printed Slip)** |
| `slips.reprintWatermark` | REPRINT — AUDIT COPY | `വീണ്ടും പ്രിന്റ് ചെയ്തത് — ഓഡിറ്റ് പകർപ്പ്` | **High (Printed Slip)** |
| `status.rejected` | Rejected Unfit (s.21) | `ഗുണനിലവാരമില്ലാത്തതിനാൽ നിരസിച്ചു (വകുപ്പ് 21)` | **High (Food Safety)** |
| `actions.reconcileUtr` | Reconcile Bank UTR | `ബാങ്ക് UTR ഒത്തുനോക്കുക` | Medium |
| `actions.runShadowDiff` | Compare Shadow-Pilot Diff | `ഷാഡോ-പൈലറ്റ് വ്യത്യാസം പരിശോധിക്കുക` | Medium |

---

## 3. Dockside Weighing, Auction Pit & Fisher Passbook (`src/web/i18n/ml.json`)

| Section | Key Count | Specific Terms to Verify with Munambam / Coastal Crew |
| :--- | :---: | :--- |
| `dockside.*` | 12 | `തുഴ നമ്പർ` (paddle number), `പെട്ടികൾ` (boxes/crates), `വള്ളം / ബോട്ട്` (vessel) |
| `workspaces.fisher*` & `split*` | 14 | 95/5 split phrasing ("നിങ്ങളുടെ മീൻ വിറ്റ ഓരോ ₹100-ലും"), 40% annual bonus escrow ("ബോണസ് എസ്ക്രോ"), and Web Speech Malayalam TTS pronunciation |
| `weighing.*` | 30+ | Tare weight ("പെട്ടി ഭാരം / ടേർ"), digital scale connect ("ഡിജിറ്റൽ സ്കെയിൽ"), monsoon trawl ban ("ട്രോളിംഗ് നിരോധനം"), offline queue ("ഓഫ്‌ലൈൻ ക്യൂ") |
| `pit.*` & `buyer.*` | 50+ | Dutch clock ("ഡച്ച് ക്ലോക്ക്"), floor price block ("തറവില നിയന്ത്രണം"), escrow headroom ("എസ്ക്രോ പരിധി"), gate pass ("ഗേറ്റ് പാസ്") |
| `harbour.*`, `reports.*`, `platform.*` | 160+ | Dual-key reversal ("ഇരട്ട അംഗീകാര റദ്ദാക്കൽ"), GST invoice ("ജി.എസ്.ടി ഇൻവോയ്സ്"), DPDP privacy export/erasure ("വ്യക്തിവിവര ഡൗൺലോഡ് / നീക്കംചെയ്യൽ") |

---

## 4. SMS & WhatsApp DLT Unicode Templates (`core.notification_templates` & `src/server/modules/notifications/service.ts`)

| Template Code | Locale | Draft Unicode Text | Requirement |
| :--- | :---: | :--- | :--- |
| `OTP_LOGIN` | `ml` | `HarbourOS ലോഗിൻ OTP: {#var#}. ഇത് ആരുമായും പങ്കുവയ്ക്കരുത്.` | TRAI DLT portal approval (Unicode `unicode=1`) |
| `LOT_SOLD` | `ml` | `ലോട്ട് {#lotCode#} വിറ്റു. ആകെ തുക ₹{#grossInr#}, നിങ്ങളുടെ വിഹിതം ₹{#netInr#}.` | TRAI DLT portal approval + variable length check |
| `PAYOUT_READY` | `ml` | `നിങ്ങളുടെ ₹{#amountInr#} തുക ബാങ്ക് ബാച്ച് {#batchCode#} വഴി അയച്ചു.` | TRAI DLT portal approval + UTR confirmation wording |

---

## Sign-Off Record
- **Reviewer Name:** _Pending human assignment_
- **Coastal District / Harbour:** _Pending (Munambam HMS / Fisheries Dept)_
- **Date & Revision Signed:** _Pending — update `src/web/i18n/ml.json` after native review_
