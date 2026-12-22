package billing

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/harbouros/backend/internal/auth"
	"github.com/harbouros/backend/internal/db"
	"github.com/harbouros/backend/internal/domain/gst"
	"github.com/harbouros/backend/internal/modules/common"
	"github.com/harbouros/backend/internal/rbac"
)

type Service struct {
	Pools *db.Pools
	Now   func() time.Time
}

func NewService(pools *db.Pools) *Service {
	return &Service{Pools: pools, Now: time.Now}
}

func (s *Service) now() time.Time {
	if s.Now != nil {
		return s.Now()
	}
	return time.Now()
}

type GSTDocumentView struct {
	DocumentID        string `json:"documentId"`
	DocType           string `json:"docType"`
	FinancialYear     string `json:"financialYear"`
	SequenceNo        int    `json:"sequenceNo"`
	DocumentNumber    string `json:"documentNumber"`
	BusinessDate      string `json:"businessDate"`
	BillingMonth      string `json:"billingMonth"`
	ReferenceType     string `json:"referenceType"`
	ReferenceID       string `json:"referenceId"`
	SupplierName      string `json:"supplierName"`
	SupplierGSTIN     string `json:"supplierGstin,omitempty"`
	SupplierStateCode string `json:"supplierStateCode"`
	RecipientName     string `json:"recipientName"`
	RecipientGSTIN    string `json:"recipientGstin,omitempty"`
	PlaceOfSupplyCode string `json:"placeOfSupplyStateCode"`
	SupplyScope       string `json:"supplyScope"`
	HSNSACCode        string `json:"hsnSacCode"`
	GSTRateBps        int    `json:"gstRateBps"`
	TaxableValuePaise int64  `json:"taxableValuePaise"`
	CGSTPaise         int64  `json:"cgstPaise"`
	SGSTPaise         int64  `json:"sgstPaise"`
	IGSTPaise         int64  `json:"igstPaise"`
	TotalTaxPaise     int64  `json:"totalTaxPaise"`
	TotalInvoicePaise int64  `json:"totalInvoicePaise"`
}

func nextSequenceInTx(ctx context.Context, tx pgx.Tx, tenantID, shortCode string, docType gst.DocType, fy string, nowISO string) (int, string, error) {
	prefix := fmt.Sprintf("%s/%s/%s", docType, shortCode, fy)
	var seq int
	if err := tx.QueryRow(ctx, `
		INSERT INTO ledger.invoice_sequences (sequence_id, tenant_id, doc_type, financial_year, prefix, last_seq, updated_at)
		VALUES ($1,$2,$3,$4,$5,1,$6)
		ON CONFLICT (tenant_id, doc_type, financial_year)
		DO UPDATE SET last_seq = ledger.invoice_sequences.last_seq + 1, updated_at = EXCLUDED.updated_at
		RETURNING last_seq
	`, common.NewID("seq"), tenantID, string(docType), fy, prefix, nowISO).Scan(&seq); err != nil {
		return 0, "", err
	}
	return seq, gst.FormatDocumentNumber(shortCode, docType, fy, int64(seq)), nil
}

type AllocationDocumentsResult struct {
	BillOfSupply *GSTDocumentView `json:"billOfSupply"`
	TaxInvoice   *GSTDocumentView `json:"taxInvoice,omitempty"`
}

// IssueFromAllocation generates a Bill of Supply for fresh fish (HSN 0302, 0% GST) and,
// when buyer service fee / GST applies under tenant policy, a gap-free GST Tax Invoice.
func (s *Service) IssueFromAllocation(ctx context.Context, claims auth.SessionClaims, allocationID string) (AllocationDocumentsResult, error) {
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out AllocationDocumentsResult

	err := s.Pools.WithTenant(ctx, claims.TenantID, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, claims.TenantID)
		if err != nil {
			return err
		}
		if err := tr.AssertWritable(); err != nil {
			return err
		}

		// Load allocation + buyer + policy
		var buyerID, policyID, lotID string
		var hammerPaise, buyerFeePaise, gstPaise, gramsAlloc int64
		var boxesAlloc int
		if err := tx.QueryRow(ctx, `
			SELECT buyer_id, policy_id, lot_id, hammer_paise, harbouros_revenue_paise, gst_paise, grams_allocated, boxes_allocated
			FROM auction.sale_allocations
			WHERE allocation_id = $1 AND tenant_id = $2
		`, allocationID, claims.TenantID).Scan(&buyerID, &policyID, &lotID, &hammerPaise, &buyerFeePaise, &gstPaise, &gramsAlloc, &boxesAlloc); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("ALLOCATION_NOT_FOUND", "Sale allocation not found")
			}
			return err
		}

		var buyerName, buyerState string
		var buyerGSTIN *string
		if err := tx.QueryRow(ctx, `SELECT buyer_name, gstin, state_code FROM harbour.buyers WHERE buyer_id = $1 AND tenant_id = $2`, buyerID, claims.TenantID).Scan(&buyerName, &buyerGSTIN, &buyerState); err != nil {
			return err
		}
		var sacCode, fishHSN string
		var gstRateBps int
		if err := tx.QueryRow(ctx, `SELECT buyer_fee_sac_code, fish_hsn_code, gst_rate_bps FROM core.commission_policies WHERE policy_id = $1 AND tenant_id = $2`, policyID, claims.TenantID).Scan(&sacCode, &fishHSN, &gstRateBps); err != nil {
			return err
		}
		var legalName *string
		_ = tx.QueryRow(ctx, `SELECT legal_name FROM core.tenants WHERE tenant_id = $1`, claims.TenantID).Scan(&legalName)
		supplierName := tr.NameEn
		if legalName != nil && strings.TrimSpace(*legalName) != "" {
			supplierName = *legalName
		}

		bDate := tr.BusinessDate(now)
		fy, err := gst.IndianFinancialYear(bDate)
		if err != nil {
			return err
		}
		billingMonth := bDate[:7]
		recGSTIN := ""
		if buyerGSTIN != nil {
			recGSTIN = *buyerGSTIN
		}

		// 1. Bill of Supply for fresh fish sale (exempt HSN 0302)
		bos, err := ensureGSTDocumentInTx(ctx, tx, createDocParams{
			TenantID:          claims.TenantID,
			ShortCode:         tr.ShortCode,
			DocType:           gst.DocBillOfSupply,
			FY:                fy,
			BusinessDate:      bDate,
			BillingMonth:      billingMonth,
			ReferenceType:     "ALLOCATION",
			ReferenceID:       allocationID,
			PolicyID:          policyID,
			SupplierName:      supplierName,
			SupplierGSTIN:     tr.GSTIN,
			SupplierState:     tr.StateCode,
			RecipientEntityID: buyerID,
			RecipientName:     buyerName,
			RecipientGSTIN:    recGSTIN,
			PlaceOfSupply:     buyerState,
			HSNSACCode:        fishHSN,
			GSTRateBps:        0,
			TaxablePaise:      hammerPaise,
			LineDescription:   fmt.Sprintf("Fresh Fish Auction Lot %s (%d boxes / %.2f kg)", lotID, boxesAlloc, float64(gramsAlloc)/1000.0),
			QuantityLabel:     fmt.Sprintf("%d boxes", boxesAlloc),
			ActorUserID:       claims.Sub,
			NowISO:            nowISO,
		})
		if err != nil {
			return err
		}
		out.BillOfSupply = &bos

		// 2. Tax Invoice for Buyer Service Fee + GST (when applicable under HYBRID policy)
		if buyerFeePaise > 0 || gstPaise > 0 {
			taxable := buyerFeePaise
			ti, err := ensureGSTDocumentInTx(ctx, tx, createDocParams{
				TenantID:          claims.TenantID,
				ShortCode:         tr.ShortCode,
				DocType:           gst.DocTaxInvoice,
				FY:                fy,
				BusinessDate:      bDate,
				BillingMonth:      billingMonth,
				ReferenceType:     "ALLOCATION",
				ReferenceID:       allocationID,
				PolicyID:          policyID,
				SupplierName:      supplierName,
				SupplierGSTIN:     tr.GSTIN,
				SupplierState:     tr.StateCode,
				RecipientEntityID: buyerID,
				RecipientName:     buyerName,
				RecipientGSTIN:    recGSTIN,
				PlaceOfSupply:     buyerState,
				HSNSACCode:        sacCode,
				GSTRateBps:        gstRateBps,
				TaxablePaise:      taxable,
				LineDescription:   fmt.Sprintf("Harbour Auction Buyer Service Fee (Allocation %s)", allocationID),
				QuantityLabel:     "1 service",
				ActorUserID:       claims.Sub,
				NowISO:            nowISO,
			})
			if err != nil {
				return err
			}
			out.TaxInvoice = &ti
		}
		return nil
	})
	return out, err
}

type createDocParams struct {
	TenantID          string
	ShortCode         string
	DocType           gst.DocType
	FY                string
	BusinessDate      string
	BillingMonth      string
	ReferenceType     string
	ReferenceID       string
	PolicyID          string
	SupplierName      string
	SupplierGSTIN     string
	SupplierState     string
	RecipientEntityID string
	RecipientName     string
	RecipientGSTIN    string
	PlaceOfSupply     string
	HSNSACCode        string
	GSTRateBps        int
	TaxablePaise      int64
	LineDescription   string
	QuantityLabel     string
	ActorUserID       string
	NowISO            string
}

func ensureGSTDocumentInTx(ctx context.Context, tx pgx.Tx, p createDocParams) (GSTDocumentView, error) {
	// Idempotent check for existing (tenant_id, doc_type, reference_type, reference_id)
	var existing GSTDocumentView
	var supG, recG *string
	err := tx.QueryRow(ctx, `
		SELECT document_id, doc_type, financial_year, sequence_no, document_number,
		       business_date, billing_month, reference_type, reference_id,
		       supplier_name, supplier_gstin, supplier_state_code,
		       recipient_name, recipient_gstin, place_of_supply_state_code, supply_scope,
		       hsn_sac_code, gst_rate_bps, taxable_value_paise, cgst_paise, sgst_paise,
		       igst_paise, total_tax_paise, total_invoice_paise
		FROM ledger.gst_documents
		WHERE tenant_id = $1 AND doc_type = $2 AND reference_type = $3 AND reference_id = $4
		LIMIT 1
	`, p.TenantID, string(p.DocType), p.ReferenceType, p.ReferenceID).Scan(
		&existing.DocumentID, &existing.DocType, &existing.FinancialYear, &existing.SequenceNo,
		&existing.DocumentNumber, &existing.BusinessDate, &existing.BillingMonth,
		&existing.ReferenceType, &existing.ReferenceID, &existing.SupplierName, &supG,
		&existing.SupplierStateCode, &existing.RecipientName, &recG, &existing.PlaceOfSupplyCode,
		&existing.SupplyScope, &existing.HSNSACCode, &existing.GSTRateBps, &existing.TaxableValuePaise,
		&existing.CGSTPaise, &existing.SGSTPaise, &existing.IGSTPaise, &existing.TotalTaxPaise,
		&existing.TotalInvoicePaise,
	)
	if err == nil {
		if supG != nil {
			existing.SupplierGSTIN = *supG
		}
		if recG != nil {
			existing.RecipientGSTIN = *recG
		}
		return existing, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return GSTDocumentView{}, err
	}

	split, err := gst.ComputeTaxSplit(p.TaxablePaise, int64(p.GSTRateBps), p.SupplierState, p.PlaceOfSupply)
	if err != nil {
		return GSTDocumentView{}, err
	}
	seqNo, docNo, err := nextSequenceInTx(ctx, tx, p.TenantID, p.ShortCode, p.DocType, p.FY, p.NowISO)
	if err != nil {
		return GSTDocumentView{}, err
	}
	docID := common.NewID("gst")
	var supGPtr, recGPtr, recEntPtr, polPtr *string
	if p.SupplierGSTIN != "" {
		v := p.SupplierGSTIN
		supGPtr = &v
	}
	if p.RecipientGSTIN != "" {
		v := p.RecipientGSTIN
		recGPtr = &v
	}
	if p.RecipientEntityID != "" {
		v := p.RecipientEntityID
		recEntPtr = &v
	}
	if p.PolicyID != "" {
		v := p.PolicyID
		polPtr = &v
	}

	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.gst_documents (
			document_id, tenant_id, doc_type, financial_year, sequence_no, document_number,
			business_date, billing_month, reference_type, reference_id, policy_id,
			supplier_name, supplier_gstin, supplier_state_code, recipient_entity_id,
			recipient_name, recipient_gstin, place_of_supply_state_code, supply_scope,
			hsn_sac_code, gst_rate_bps, taxable_value_paise, cgst_paise, sgst_paise,
			igst_paise, total_tax_paise, total_invoice_paise, created_by_user_id, created_at
		) VALUES (
			$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29
		)
	`, docID, p.TenantID, string(p.DocType), p.FY, seqNo, docNo,
		p.BusinessDate, p.BillingMonth, p.ReferenceType, p.ReferenceID, polPtr,
		p.SupplierName, supGPtr, p.SupplierState, recEntPtr,
		p.RecipientName, recGPtr, p.PlaceOfSupply, string(split.SupplyScope),
		p.HSNSACCode, p.GSTRateBps, split.TaxableValuePaise, split.CGSTPaise, split.SGSTPaise,
		split.IGSTPaise, split.TotalTaxPaise, split.TotalInvoicePaise, p.ActorUserID, p.NowISO); err != nil {
		return GSTDocumentView{}, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO ledger.gst_document_lines (
			line_id, document_id, tenant_id, line_no, description, hsn_sac_code,
			quantity_label, taxable_value_paise, gst_rate_bps, cgst_paise, sgst_paise,
			igst_paise, line_total_paise
		) VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12)
	`, common.NewID("gstl"), docID, p.TenantID, p.LineDescription, p.HSNSACCode, p.QuantityLabel,
		split.TaxableValuePaise, p.GSTRateBps, split.CGSTPaise, split.SGSTPaise, split.IGSTPaise, split.TotalInvoicePaise); err != nil {
		return GSTDocumentView{}, err
	}

	return GSTDocumentView{
		DocumentID: docID, DocType: string(p.DocType), FinancialYear: p.FY, SequenceNo: seqNo,
		DocumentNumber: docNo, BusinessDate: p.BusinessDate, BillingMonth: p.BillingMonth,
		ReferenceType: p.ReferenceType, ReferenceID: p.ReferenceID, SupplierName: p.SupplierName,
		SupplierGSTIN: p.SupplierGSTIN, SupplierStateCode: p.SupplierState, RecipientName: p.RecipientName,
		RecipientGSTIN: p.RecipientGSTIN, PlaceOfSupplyCode: p.PlaceOfSupply,
		SupplyScope: string(split.SupplyScope), HSNSACCode: p.HSNSACCode, GSTRateBps: p.GSTRateBps,
		TaxableValuePaise: split.TaxableValuePaise, CGSTPaise: split.CGSTPaise, SGSTPaise: split.SGSTPaise,
		IGSTPaise: split.IGSTPaise, TotalTaxPaise: split.TotalTaxPaise, TotalInvoicePaise: split.TotalInvoicePaise,
	}, nil
}

func (s *Service) RenderDocumentPDF(ctx context.Context, claims auth.SessionClaims, documentID string) (filename string, pdfBytes []byte, err error) {
	role := rbac.Role(claims.Role)
	if rbac.IsEntityBoundRole(role) && claims.EntityRefID == "" {
		return "", nil, common.ErrForbidden("ENTITY_REF_REQUIRED", "Missing entity binding for GST document access")
	}
	err = s.Pools.WithTenant(ctx, claims.TenantID, true, func(tx pgx.Tx) error {
		var d gst.PDFDocumentInput
		var docType, scope string
		var supG, recG, recEntityID *string
		var desc string
		if err := tx.QueryRow(ctx, `
			SELECT g.doc_type, g.document_number, g.business_date, g.supplier_name, g.supplier_gstin,
			       g.recipient_entity_id, g.recipient_name, g.recipient_gstin, g.place_of_supply_state_code, g.supply_scope,
			       g.hsn_sac_code, g.gst_rate_bps, g.taxable_value_paise, g.cgst_paise, g.sgst_paise,
			       g.igst_paise, g.total_tax_paise, g.total_invoice_paise,
			       COALESCE((SELECT description FROM ledger.gst_document_lines WHERE document_id = g.document_id ORDER BY line_no ASC LIMIT 1), 'Harbour Service')
			FROM ledger.gst_documents g
			WHERE g.document_id = $1 AND g.tenant_id = $2
		`, documentID, claims.TenantID).Scan(
			&docType, &d.DocumentNumber, &d.BusinessDate, &d.SupplierName, &supG,
			&recEntityID, &d.RecipientName, &recG, &d.PlaceOfSupplyCode, &scope,
			&d.HSNSACCode, &d.Split.GSTRateBps, &d.Split.TaxableValuePaise, &d.Split.CGSTPaise,
			&d.Split.SGSTPaise, &d.Split.IGSTPaise, &d.Split.TotalTaxPaise, &d.Split.TotalInvoicePaise, &desc,
		); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("DOCUMENT_NOT_FOUND", "GST document not found")
			}
			return err
		}
		if rbac.IsEntityBoundRole(role) {
			recID := ""
			if recEntityID != nil {
				recID = *recEntityID
			}
			if !rbac.RequireEntityRef(role, claims.EntityRefID, recID) {
				return common.ErrForbidden("FORBIDDEN", "Cannot download GST document belonging to another party")
			}
		}
		d.DocType = gst.DocType(docType)
		d.Split.SupplyScope = gst.SupplyScope(scope)
		d.LineDescription = desc
		if supG != nil {
			d.SupplierGSTIN = *supG
		}
		if recG != nil {
			d.RecipientGSTIN = *recG
		}
		filename = strings.ReplaceAll(d.DocumentNumber, "/", "_") + ".pdf"
		pdfBytes = gst.RenderPDF(d)
		return nil
	})
	return filename, pdfBytes, err
}

func (s *Service) ExportGSTR1CSV(ctx context.Context, tenantID, billingMonth string) (string, error) {
	if len(billingMonth) != 7 || billingMonth[4] != '-' {
		return "", common.ErrBadRequest("INVALID_BILLING_MONTH", "billingMonth must be YYYY-MM")
	}
	var records []gst.GSTR1Record
	err := s.Pools.WithTenant(ctx, tenantID, true, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `
			SELECT doc_type, document_number, business_date, COALESCE(recipient_gstin,''),
			       recipient_name, place_of_supply_state_code, supply_scope, hsn_sac_code,
			       gst_rate_bps, taxable_value_paise, cgst_paise, sgst_paise, igst_paise, total_invoice_paise
			FROM ledger.gst_documents
			WHERE tenant_id = $1 AND billing_month = $2
			ORDER BY doc_type ASC, sequence_no ASC
		`, tenantID, billingMonth)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var r gst.GSTR1Record
			var dt, sc string
			if err := rows.Scan(&dt, &r.DocumentNumber, &r.BusinessDate, &r.RecipientGSTIN,
				&r.RecipientName, &r.PlaceOfSupplyStateCode, &sc, &r.HSNSACCode,
				&r.GSTRateBps, &r.TaxableValuePaise, &r.CGSTPaise, &r.SGSTPaise,
				&r.IGSTPaise, &r.TotalInvoicePaise); err != nil {
				return err
			}
			r.DocType = gst.DocType(dt)
			r.SupplyScope = gst.SupplyScope(sc)
			records = append(records, r)
		}
		return rows.Err()
	})
	if err != nil {
		return "", err
	}
	return gst.FormatGSTR1CSV(records), nil
}

// --- SaaS Billing (Mode A Fixed Subscription + Grace Period + Same GST Invoice Engine) ---

type SaaSSubscriptionView struct {
	SubscriptionID  string `json:"subscriptionId"`
	TenantID        string `json:"tenantId"`
	PlanCode        string `json:"planCode"`
	PlanName        string `json:"planName"`
	CommercialMode  string `json:"commercialMode"`
	MonthlyFeePaise int64  `json:"monthlyFeePaise"`
	GracePeriodDays int    `json:"gracePeriodDays"`
	Status          string `json:"status"`
	LegalSignoffRef string `json:"legalSignoffRef,omitempty"`
}

type UpdateSubscriptionInput struct {
	PlanCode        string `json:"planCode"`
	PlanName        string `json:"planName"`
	CommercialMode  string `json:"commercialMode"`
	MonthlyFeePaise int64  `json:"monthlyFeePaise"`
	GracePeriodDays int    `json:"gracePeriodDays"`
	LegalSignoffRef string `json:"legalSignoffRef"`
}

func (s *Service) UpdateSubscription(ctx context.Context, actorUserID, targetTenantID string, in UpdateSubscriptionInput) (SaaSSubscriptionView, error) {
	mode := strings.ToUpper(strings.TrimSpace(in.CommercialMode))
	if mode == "" {
		mode = "FIXED_SAAS_ONLY"
	}
	// Statutory safeguard: revenue share requires explicit policy mode + legal sign-off!
	if mode != "FIXED_SAAS_ONLY" && strings.TrimSpace(in.LegalSignoffRef) == "" {
		return SaaSSubscriptionView{}, common.ErrUnprocessable("LEGAL_SIGNOFF_REQUIRED", "Non-FIXED_SAAS_ONLY commercial mode requires explicit legalSignoffRef")
	}
	if in.MonthlyFeePaise < 0 || in.GracePeriodDays < 0 || in.GracePeriodDays > 90 {
		return SaaSSubscriptionView{}, common.ErrBadRequest("INVALID_PLAN", "Invalid monthlyFeePaise or gracePeriodDays (0..90)")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out SaaSSubscriptionView

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		var signPtr *string
		if strings.TrimSpace(in.LegalSignoffRef) != "" {
			v := strings.TrimSpace(in.LegalSignoffRef)
			signPtr = &v
		}
		if _, err := tx.Exec(ctx, `
			UPDATE core.saas_subscriptions
			SET plan_code = COALESCE(NULLIF($1,''), plan_code),
			    plan_name = COALESCE(NULLIF($2,''), plan_name),
			    commercial_mode = $3, monthly_fee_paise = $4, grace_period_days = $5,
			    legal_signoff_ref = $6, updated_at = $7
			WHERE tenant_id = $8
		`, strings.TrimSpace(in.PlanCode), strings.TrimSpace(in.PlanName), mode, in.MonthlyFeePaise, in.GracePeriodDays, signPtr, nowISO, targetTenantID); err != nil {
			return err
		}
		if err := common.WriteAudit(ctx, tx, targetTenantID, actorUserID, "SUPER_ADMIN", "SAAS_SUBSCRIPTION_UPDATED", "SAAS_SUBSCRIPTION", targetTenantID, map[string]any{
			"commercialMode": mode, "monthlyFeePaise": in.MonthlyFeePaise, "gracePeriodDays": in.GracePeriodDays,
		}, now); err != nil {
			return err
		}
		var signOut *string
		err := tx.QueryRow(ctx, `
			SELECT subscription_id, tenant_id, plan_code, plan_name, commercial_mode, monthly_fee_paise, grace_period_days, status, legal_signoff_ref
			FROM core.saas_subscriptions WHERE tenant_id = $1
		`, targetTenantID).Scan(&out.SubscriptionID, &out.TenantID, &out.PlanCode, &out.PlanName, &out.CommercialMode, &out.MonthlyFeePaise, &out.GracePeriodDays, &out.Status, &signOut)
		if signOut != nil {
			out.LegalSignoffRef = *signOut
		}
		return err
	})
	return out, err
}

type SaaSInvoiceView struct {
	SaaSInvoiceID  string          `json:"saasInvoiceId"`
	TenantID       string          `json:"tenantId"`
	BillingMonth   string          `json:"billingMonth"`
	BaseFeePaise   int64           `json:"baseFeePaise"`
	GSTPaise       int64           `json:"gstPaise"`
	TotalPaise     int64           `json:"totalPaise"`
	DueDate        string          `json:"dueDate"`
	GraceUntilDate string          `json:"graceUntilDate"`
	PaymentStatus  string          `json:"paymentStatus"`
	GSTDocument    GSTDocumentView `json:"gstDocument"`
}

func (s *Service) GenerateMonthlySaaSInvoice(ctx context.Context, actorUserID, targetTenantID, billingMonth string) (SaaSInvoiceView, error) {
	if len(billingMonth) != 7 || billingMonth[4] != '-' {
		return SaaSInvoiceView{}, common.ErrBadRequest("INVALID_BILLING_MONTH", "billingMonth must be YYYY-MM")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var out SaaSInvoiceView

	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT set_config('app.tenant_id', $1, true)`, targetTenantID); err != nil {
			return err
		}
		tr, err := common.LoadTenantRuntime(ctx, tx, targetTenantID)
		if err != nil {
			return err
		}
		var subID, planName string
		var feePaise int64
		var graceDays int
		if err := tx.QueryRow(ctx, `
			SELECT subscription_id, plan_name, monthly_fee_paise, grace_period_days
			FROM core.saas_subscriptions WHERE tenant_id = $1
		`, targetTenantID).Scan(&subID, &planName, &feePaise, &graceDays); err != nil {
			return common.ErrNotFound("SUBSCRIPTION_NOT_FOUND", "SaaS subscription not found")
		}
		var saasSAC string
		var saasGSTRate int
		if err := tx.QueryRow(ctx, `SELECT saas_sac_code, saas_gst_rate_bps FROM core.commission_policies WHERE policy_id = $1`, tr.ActivePolicyID).Scan(&saasSAC, &saasGSTRate); err != nil {
			saasSAC = "998314"
			saasGSTRate = 1800
		}

		bDate := tr.BusinessDate(now)
		fy, err := gst.IndianFinancialYear(bDate)
		if err != nil {
			return err
		}
		doc, err := ensureGSTDocumentInTx(ctx, tx, createDocParams{
			TenantID:          targetTenantID,
			ShortCode:         tr.ShortCode,
			DocType:           gst.DocSaaSTaxInvoice,
			FY:                fy,
			BusinessDate:      bDate,
			BillingMonth:      billingMonth,
			ReferenceType:     "SAAS_SUBSCRIPTION",
			ReferenceID:       subID + ":" + billingMonth,
			PolicyID:          tr.ActivePolicyID,
			SupplierName:      "HarbourOS Platform Technologies Pvt Ltd",
			SupplierGSTIN:     "32AABCH1001A1Z5",
			SupplierState:     "32",
			RecipientEntityID: targetTenantID,
			RecipientName:     tr.NameEn,
			RecipientGSTIN:    tr.GSTIN,
			PlaceOfSupply:     tr.StateCode,
			HSNSACCode:        saasSAC,
			GSTRateBps:        saasGSTRate,
			TaxablePaise:      feePaise,
			LineDescription:   fmt.Sprintf("%s — Billing Month %s", planName, billingMonth),
			QuantityLabel:     "1 month",
			ActorUserID:       actorUserID,
			NowISO:            nowISO,
		})
		if err != nil {
			return err
		}

		baseDate, _ := time.Parse("2006-01-02", bDate)
		dueDate := baseDate.AddDate(0, 0, 15).Format("2006-01-02")
		graceUntil := baseDate.AddDate(0, 0, 15+graceDays).Format("2006-01-02")
		invID := common.NewID("sinv")

		// Idempotent insert/lookup per (tenant_id, billing_month)
		err = tx.QueryRow(ctx, `
			SELECT saas_invoice_id, due_date, grace_until_date, payment_status
			FROM ledger.saas_invoices WHERE tenant_id = $1 AND billing_month = $2
		`, targetTenantID, billingMonth).Scan(&invID, &dueDate, &graceUntil, &out.PaymentStatus)
		if errors.Is(err, pgx.ErrNoRows) {
			out.PaymentStatus = "UNPAID"
			if _, err := tx.Exec(ctx, `
				INSERT INTO ledger.saas_invoices (
					saas_invoice_id, tenant_id, subscription_id, gst_document_id, billing_month,
					base_fee_paise, gst_paise, total_paise, due_date, grace_until_date,
					payment_status, created_at, updated_at
				) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'UNPAID',$11,$11)
			`, invID, targetTenantID, subID, doc.DocumentID, billingMonth,
				doc.TaxableValuePaise, doc.TotalTaxPaise, doc.TotalInvoicePaise, dueDate, graceUntil, nowISO); err != nil {
				return err
			}
		} else if err != nil {
			return err
		}

		out = SaaSInvoiceView{
			SaaSInvoiceID: invID, TenantID: targetTenantID, BillingMonth: billingMonth,
			BaseFeePaise: doc.TaxableValuePaise, GSTPaise: doc.TotalTaxPaise, TotalPaise: doc.TotalInvoicePaise,
			DueDate: dueDate, GraceUntilDate: graceUntil, PaymentStatus: out.PaymentStatus, GSTDocument: doc,
		}
		return nil
	})
	return out, err
}

func (s *Service) MarkSaaSInvoicePaid(ctx context.Context, actorUserID, saasInvoiceID, paymentRef string) (string, error) {
	if strings.TrimSpace(paymentRef) == "" {
		return "", common.ErrBadRequest("PAYMENT_REF_REQUIRED", "paymentRef is required")
	}
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var tenantID string
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `
			UPDATE ledger.saas_invoices
			SET payment_status = 'PAID', paid_at = $1, payment_ref = $2, updated_at = $1
			WHERE saas_invoice_id = $3
			RETURNING tenant_id
		`, nowISO, strings.TrimSpace(paymentRef), saasInvoiceID).Scan(&tenantID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return common.ErrNotFound("INVOICE_NOT_FOUND", "SaaS invoice not found")
			}
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE core.saas_subscriptions SET status = 'ACTIVE', updated_at = $1 WHERE tenant_id = $2 AND status = 'GRACE_PERIOD'`, nowISO, tenantID); err != nil {
			return fmt.Errorf("reactivate saas subscription: %w", err)
		}
		return common.WriteAudit(ctx, tx, tenantID, actorUserID, "SUPER_ADMIN", "SAAS_INVOICE_PAID", "SAAS_INVOICE", saasInvoiceID, map[string]any{"paymentRef": paymentRef}, now)
	})
	return tenantID, err
}

// EnforceGracePeriod evaluates unpaid SaaS invoices against today's date, transitioning to GRACE_PERIOD
// after due_date and suspending the tenant (read-only) once past grace_until_date.
func (s *Service) EnforceGracePeriod(ctx context.Context, targetTenantID string) (string, error) {
	now := s.now().UTC()
	nowISO := common.NowUTCISO(now)
	var resultingStatus string
	err := s.Pools.WithPlatform(ctx, false, func(tx pgx.Tx) error {
		tr, err := common.LoadTenantRuntime(ctx, tx, targetTenantID)
		if err != nil {
			return err
		}
		today := tr.BusinessDate(now)
		resultingStatus = tr.Status

		var invID, dueDate, graceUntil string
		err = tx.QueryRow(ctx, `
			SELECT saas_invoice_id, due_date, grace_until_date
			FROM ledger.saas_invoices
			WHERE tenant_id = $1 AND payment_status IN ('UNPAID','OVERDUE')
			ORDER BY due_date ASC LIMIT 1
		`, targetTenantID).Scan(&invID, &dueDate, &graceUntil)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if today > graceUntil {
			if _, err := tx.Exec(ctx, `UPDATE ledger.saas_invoices SET payment_status = 'OVERDUE', updated_at = $1 WHERE saas_invoice_id = $2`, nowISO, invID); err != nil {
				return fmt.Errorf("mark saas invoice overdue: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE core.saas_subscriptions SET status = 'SUSPENDED', updated_at = $1 WHERE tenant_id = $2`, nowISO, targetTenantID); err != nil {
				return fmt.Errorf("suspend saas subscription: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE core.tenants SET status = 'SUSPENDED', suspended_at = $1, suspension_reason = 'SaaS invoice overdue past grace period' WHERE tenant_id = $2 AND status = 'ACTIVE'`, nowISO, targetTenantID); err != nil {
				return fmt.Errorf("suspend overdue tenant: %w", err)
			}
			resultingStatus = "SUSPENDED"
		} else if today > dueDate {
			if _, err := tx.Exec(ctx, `UPDATE ledger.saas_invoices SET payment_status = 'OVERDUE', updated_at = $1 WHERE saas_invoice_id = $2`, nowISO, invID); err != nil {
				return fmt.Errorf("mark saas invoice overdue: %w", err)
			}
			if _, err := tx.Exec(ctx, `UPDATE core.saas_subscriptions SET status = 'GRACE_PERIOD', updated_at = $1 WHERE tenant_id = $2`, nowISO, targetTenantID); err != nil {
				return fmt.Errorf("transition saas subscription to grace: %w", err)
			}
			resultingStatus = "GRACE_PERIOD"
		}
		return nil
	})
	return resultingStatus, err
}
