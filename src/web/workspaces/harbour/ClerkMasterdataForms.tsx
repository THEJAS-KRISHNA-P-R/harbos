import React, { useState } from 'react';
import { Ship, UserPlus, Store, Fish, CheckCircle2, BadgeCheck, ArchiveX } from 'lucide-react';
import { Button, Card, Input, Select, Tabs, Toast } from '@web/ui/index.tsx';
import { apiRequest, type BootstrapData } from '@web/lib/api.ts';

export type ClerkFormTab = 'vessel' | 'fisherman' | 'buyer' | 'species' | 'licence' | 'deactivate';

export const ClerkMasterdataForms: React.FC<{
  data: BootstrapData;
  token: string;
  initialTab?: ClerkFormTab | undefined;
  onTabChange?: ((tab: ClerkFormTab) => void) | undefined;
  onRefresh: () => Promise<void>;
}> = ({ data, token, initialTab, onTabChange, onRefresh }) => {
  const [tab, setTab] = useState<ClerkFormTab>(initialTab ?? 'fisherman');
  const [submitting, setSubmitting] = useState(false);

  React.useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);
  const [feedback, setFeedback] = useState<{
    tone: 'ok' | 'danger';
    title: string;
    msg: string;
  } | null>(null);

  // Vessel state
  const [vesselNameEn, setVesselNameEn] = useState('');
  const [vesselNameMl, setVesselNameMl] = useState('');
  const [registrationNo, setRegistrationNo] = useState('');
  const [ownerFishermanId, setOwnerFishermanId] = useState(
    data.fishermen[0]?.fisherman_id ?? ''
  );
  const [hasLoan, setHasLoan] = useState<'false' | 'true'>('false');

  // Fisherman state
  const [fisherName, setFisherName] = useState('');
  const [fisherPhone, setFisherPhone] = useState('+91');
  const [welfareNo, setWelfareNo] = useState('');
  const [bankAcctRef, setBankAcctRef] = useState('');

  // Buyer state
  const [buyerName, setBuyerName] = useState('');
  const [paddleNo, setPaddleNo] = useState('145');
  const [gstin, setGstin] = useState('');
  const [escrowRupees, setEscrowRupees] = useState('50000');
  const [creditRupees, setCreditRupees] = useState('100000');

  // Species state
  const [spCode, setSpCode] = useState('');
  const [spNameEn, setSpNameEn] = useState('');
  const [spNameMl, setSpNameMl] = useState('');
  const [spSci, setSpSci] = useState('');
  const [spFloorRupees, setSpFloorRupees] = useState('450');

  // Auctioneer Licence state (Section 5 1-year validity)
  const todayIso = new Date().toISOString().slice(0, 10);
  const nextYearIso = new Date(Date.now() + 364 * 86_400_000).toISOString().slice(0, 10);
  const [licAuctioneerUserId, setLicAuctioneerUserId] = useState('USR-AUC-02');
  const [licAuctioneerName, setLicAuctioneerName] = useState('');
  const [licNo, setLicNo] = useState('');
  const [licValidFrom, setLicValidFrom] = useState(todayIso);
  const [licValidUntil, setLicValidUntil] = useState(nextYearIso);

  // Soft-deactivate state
  const [deactivateType, setDeactivateType] = useState<'vessels' | 'fishermen' | 'buyers' | 'species'>('vessels');
  const [deactivateEntityId, setDeactivateEntityId] = useState('');

  const handleSubmitVessel = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ vesselId: string; qrToken: string }>(
        '/api/v1/masterdata/vessels',
        {
          method: 'POST',
          token,
          body: {
            registrationNo: registrationNo.trim().toUpperCase(),
            vesselNameEn: vesselNameEn.trim(),
            vesselNameMl: vesselNameMl.trim() || vesselNameEn.trim(),
            ownerFishermanId: ownerFishermanId || data.fishermen[0]?.fisherman_id || 'FSH-01',
            hasActiveSocietyLoan: hasLoan === 'true',
          },
        }
      );
      setVesselNameEn('');
      setVesselNameMl('');
      setRegistrationNo('');
      setFeedback({
        tone: 'ok',
        title: `Vessel Registered (${res.vesselId})`,
        msg: `Signed dockside QR token issued: ${res.qrToken.slice(0, 26)}… Ready for immediate weighing.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Vessel Registration Failed',
        msg: err instanceof Error ? err.message : 'Unable to register vessel.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitFisherman = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ fishermanId: string }>(
        '/api/v1/masterdata/fishermen',
        {
          method: 'POST',
          token,
          body: {
            fullName: fisherName.trim(),
            phoneE164: fisherPhone.trim(),
            welfareBoardNo: welfareNo.trim().toUpperCase(),
            bankAccountRef: bankAcctRef.trim() || null,
          },
        }
      );
      setFisherName('');
      setWelfareNo('');
      setBankAcctRef('');
      setFeedback({
        tone: 'ok',
        title: `Fisherman Added (${res.fishermanId})`,
        msg: '95% Net Payable and 40% Annual Bonus Escrow double-entry ledger accounts auto-provisioned.',
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Fisherman Registration Failed',
        msg: err instanceof Error ? err.message : 'Unable to register fisherman.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitBuyer = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ buyerId: string }>('/api/v1/masterdata/buyers', {
        method: 'POST',
        token,
        body: {
          buyerName: buyerName.trim(),
          paddleNo: Math.max(1, Number(paddleNo) || 101),
          gstin: gstin.trim() ? gstin.trim().toUpperCase() : null,
          escrowBalancePaise: String(Math.round((Number(escrowRupees) || 0) * 100)),
          approvedCreditPaise: String(Math.round((Number(creditRupees) || 0) * 100)),
        },
      });
      setBuyerName('');
      setGstin('');
      setFeedback({
        tone: 'ok',
        title: `Buyer Registered (${res.buyerId})`,
        msg: `Paddle #${paddleNo} is now active on all auction pit terminals with its ledger receivable account.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Buyer Registration Failed',
        msg: err instanceof Error ? err.message : 'Unable to register buyer.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitSpecies = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const floorPaise = Math.max(100, Math.round((Number(spFloorRupees) || 100) * 100));
      const res = await apiRequest<{ speciesId: string }>('/api/v1/masterdata/species', {
        method: 'POST',
        token,
        body: {
          code: spCode.trim().toUpperCase(),
          nameEn: spNameEn.trim(),
          nameMl: spNameMl.trim() || spNameEn.trim(),
          scientificName: spSci.trim() || 'Marine Teleost',
          floorPricePaisePerKg: String(floorPaise),
          exportEligible: true,
        },
      });
      setSpCode('');
      setSpNameEn('');
      setSpNameMl('');
      setSpSci('');
      setFeedback({
        tone: 'ok',
        title: `Species Added (${res.speciesId})`,
        msg: `Floor price ₹${spFloorRupees}/kg published immediately to weighing scales and pit pads.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Species Save Failed',
        msg: err instanceof Error ? err.message : 'Unable to save species.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitLicence = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ licenceId: string; payableAccountId: string }>(
        '/api/v1/masterdata/licences',
        {
          method: 'POST',
          token,
          body: {
            auctioneerUserId: licAuctioneerUserId.trim(),
            auctioneerName: licAuctioneerName.trim(),
            licenceNo: licNo.trim().toUpperCase(),
            status: 'ACTIVE',
            validFrom: licValidFrom,
            validUntil: licValidUntil,
          },
        }
      );
      setLicAuctioneerName('');
      setLicNo('');
      setFeedback({
        tone: 'ok',
        title: `Auctioneer Licence Issued (${res.licenceId})`,
        msg: `Section 5 licence registered (${licValidFrom} to ${licValidUntil}) with auto-provisioned payable account ${res.payableAccountId}.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Licence Issuance Failed',
        msg: err instanceof Error ? err.message : 'Unable to issue auctioneer licence.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const deactivateOptions =
    deactivateType === 'vessels'
      ? data.vessels.map((v) => ({
          value: v.vessel_id,
          label: `${v.vessel_name_en} (${v.registration_no})`,
        }))
      : deactivateType === 'fishermen'
        ? data.fishermen.map((f) => ({
            value: f.fisherman_id,
            label: `${f.full_name} (${f.fisherman_id})`,
          }))
        : deactivateType === 'buyers'
          ? data.buyers.map((b) => ({
              value: b.buyer_id,
              label: `#${b.paddle_no} ${b.buyer_name}`,
            }))
          : data.species.map((s) => ({
              value: s.species_id,
              label: `${s.name_en} (${s.code})`,
            }));

  const resolvedDeactivateId = deactivateEntityId || deactivateOptions[0]?.value || '';

  const handleDeactivateRecord = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!resolvedDeactivateId) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      await apiRequest(
        `/api/v1/masterdata/${deactivateType}/${encodeURIComponent(resolvedDeactivateId)}/deactivate`,
        {
          method: 'POST',
          token,
        }
      );
      setDeactivateEntityId('');
      setFeedback({
        tone: 'ok',
        title: `Record Deactivated (${resolvedDeactivateId})`,
        msg: `Soft-deactivated in ${deactivateType} while preserving all historical Act 16 ledger references.`,
      });
      await onRefresh();
    } catch (err) {
      setFeedback({
        tone: 'danger',
        title: 'Deactivation Failed',
        msg: err instanceof Error ? err.message : 'Unable to deactivate masterdata record.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card
      title="Harbour Clerk Quick Registration"
      subtitle="Register visiting boats, fishermen, wholesale buyers, catch species, and Section 5 auctioneer licences"
    >
      <div className="flex flex-col gap-4" data-testid="clerk-masterdata-forms">
        <Tabs
          items={[
            { id: 'fisherman', label: '1. Fishermen', badge: data.fishermen.length },
            { id: 'vessel', label: '2. Vessels', badge: data.vessels.length },
            { id: 'species', label: '3. Species', badge: data.species.length },
            { id: 'buyer', label: '4. Buyers', badge: data.buyers.length },
            { id: 'licence', label: 'Licences', badge: data.licences.length },
            { id: 'deactivate', label: 'Retire' },
          ]}
          activeId={tab}
          onChange={(id) => {
            const next = id as ClerkFormTab;
            setTab(next);
            onTabChange?.(next);
            setFeedback(null);
          }}
        />

        {feedback && (
          <Toast
            tone={feedback.tone}
            title={feedback.title}
            message={feedback.msg}
            onDismiss={() => setFeedback(null)}
          />
        )}

        {tab === 'vessel' && (
          <div className="flex flex-col gap-3">
            {data.fishermen.length === 0 && (
              <div className="p-3 rounded-[var(--radius-control)] border cue-surface-amber cue-stripe-amber flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>Register at least 1 Fisherman in Step 1 before linking a vessel.</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setTab('fisherman');
                    onTabChange?.('fisherman');
                  }}
                >
                  Go to 1. Fishermen →
                </Button>
              </div>
            )}
            <form onSubmit={handleSubmitVessel} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-end">
              <Input
                label="Vessel Name (English)"
                required
                value={vesselNameEn}
                onChange={(e) => setVesselNameEn(e.target.value)}
                placeholder="e.g. St. Antony Star"
              />
              <Input
                label="Registration No."
                required
                mono
                value={registrationNo}
                onChange={(e) => setRegistrationNo(e.target.value)}
                placeholder="IND-KL-07-MM-884"
              />
              <Select
                label="Owner Fisherman"
                value={ownerFishermanId || data.fishermen[0]?.fisherman_id || ''}
                onChange={(e) => setOwnerFishermanId(e.target.value)}
                options={
                  data.fishermen.length > 0
                    ? data.fishermen.map((f) => ({
                        value: f.fisherman_id,
                        label: `${f.full_name} (${f.fisherman_id})`,
                      }))
                    : [{ value: '', label: 'Add a Fisherman first (Step 1)' }]
                }
              />
              <Input
                label="Local / Manglish Name (Optional)"
                value={vesselNameMl}
                onChange={(e) => setVesselNameMl(e.target.value)}
                placeholder="e.g. സെന്റ് ആന്റണി"
              />
              <Select
                label="Co-op Society Loan Tied?"
                value={hasLoan}
                onChange={(e) => setHasLoan(e.target.value as 'false' | 'true')}
                options={[
                  { value: 'false', label: 'No — Free vessel' },
                  { value: 'true', label: 'Yes — Co-op deputed auctioneer required' },
                ]}
              />
              <Button
                type="submit"
                variant="primary"
                loading={submitting}
                disabled={!submitting && data.fishermen.length === 0}
                data-testid="clerk-submit-vessel-btn"
                icon={<Ship className="w-4 h-4" />}
              >
                Register Vessel & Issue QR
              </Button>
            </form>
          </div>
        )}

        {tab === 'fisherman' && (
          <form onSubmit={handleSubmitFisherman} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-end">
            <Input
              label="Full Name"
              required
              value={fisherName}
              onChange={(e) => setFisherName(e.target.value)}
              placeholder="e.g. Babu Joseph"
            />
            <Input
              label="Mobile (E.164)"
              required
              mono
              value={fisherPhone}
              onChange={(e) => setFisherPhone(e.target.value)}
              placeholder="+919847001122"
            />
            <Input
              label="Welfare Board ID"
              required
              mono
              value={welfareNo}
              onChange={(e) => setWelfareNo(e.target.value)}
              placeholder="KFWFB-2026-441"
            />
            <div className="sm:col-span-2">
              <Input
                label="Bank Account / IFSC Ref (Optional)"
                mono
                value={bankAcctRef}
                onChange={(e) => setBankAcctRef(e.target.value)}
                placeholder="FDRL0001001 / 10010100452100"
              />
            </div>
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              data-testid="clerk-submit-fisherman-btn"
              icon={<UserPlus className="w-4 h-4" />}
            >
              Add Fisherman & Ledger
            </Button>
          </form>
        )}

        {tab === 'buyer' && (
          <form onSubmit={handleSubmitBuyer} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-end">
            <Input
              label="Buyer / Export Firm Name"
              required
              value={buyerName}
              onChange={(e) => setBuyerName(e.target.value)}
              placeholder="e.g. Cochin Bay Marine Exports"
            />
            <Input
              label="Auction Paddle #"
              required
              type="number"
              mono
              value={paddleNo}
              onChange={(e) => setPaddleNo(e.target.value)}
            />
            <Input
              label="GSTIN (Optional — validated)"
              mono
              value={gstin}
              onChange={(e) => setGstin(e.target.value)}
              placeholder="32AAACM3025E1Z5"
            />
            <Input
              label="Opening Escrow Deposit (₹)"
              type="number"
              mono
              value={escrowRupees}
              onChange={(e) => setEscrowRupees(e.target.value)}
            />
            <Input
              label="Approved Credit Limit (₹)"
              type="number"
              mono
              value={creditRupees}
              onChange={(e) => setCreditRupees(e.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              data-testid="clerk-submit-buyer-btn"
              icon={<Store className="w-4 h-4" />}
            >
              Register Wholesale Buyer
            </Button>
          </form>
        )}

        {tab === 'species' && (
          <form onSubmit={handleSubmitSpecies} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-end">
            <Input
              label="Species Code"
              required
              mono
              value={spCode}
              onChange={(e) => setSpCode(e.target.value)}
              placeholder="e.g. POM"
            />
            <Input
              label="English Name"
              required
              value={spNameEn}
              onChange={(e) => setSpNameEn(e.target.value)}
              placeholder="e.g. Silver Pomfret"
            />
            <Input
              label="Malayalam / Manglish Name"
              value={spNameMl}
              onChange={(e) => setSpNameMl(e.target.value)}
              placeholder="ആവോലി (Avoli)"
            />
            <Input
              label="Scientific Name"
              value={spSci}
              onChange={(e) => setSpSci(e.target.value)}
              placeholder="Pampus argenteus"
            />
            <Input
              label="Statutory Floor Price (₹/kg)"
              required
              type="number"
              mono
              value={spFloorRupees}
              onChange={(e) => setSpFloorRupees(e.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              data-testid="clerk-submit-species-btn"
              icon={<Fish className="w-4 h-4" />}
            >
              Save Species & Floor
            </Button>
          </form>
        )}

        {tab === 'licence' && (
          <form onSubmit={handleSubmitLicence} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-end">
            <Input
              label="Auctioneer Full Name"
              required
              value={licAuctioneerName}
              onChange={(e) => setLicAuctioneerName(e.target.value)}
              placeholder="e.g. Suresh Nair"
              data-testid="clerk-licence-name-input"
            />
            <Input
              label="Section 5 Licence No."
              required
              mono
              value={licNo}
              onChange={(e) => setLicNo(e.target.value)}
              placeholder="KL-MUN-AUC-2026-09"
              data-testid="clerk-licence-no-input"
            />
            <Input
              label="Operator User ID"
              required
              mono
              value={licAuctioneerUserId}
              onChange={(e) => setLicAuctioneerUserId(e.target.value)}
            />
            <Input
              label="Valid From"
              type="date"
              required
              value={licValidFrom}
              onChange={(e) => setLicValidFrom(e.target.value)}
            />
            <Input
              label="Valid Until (Max 1 Year)"
              type="date"
              required
              value={licValidUntil}
              onChange={(e) => setLicValidUntil(e.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              data-testid="clerk-submit-licence-btn"
              icon={<BadgeCheck className="w-4 h-4" />}
            >
              Issue Auctioneer Licence
            </Button>
          </form>
        )}

        {tab === 'deactivate' && (
          <form onSubmit={handleDeactivateRecord} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <Select
              label="Registry Entity"
              value={deactivateType}
              onChange={(e) => {
                setDeactivateType(e.target.value as 'vessels' | 'fishermen' | 'buyers' | 'species');
                setDeactivateEntityId('');
              }}
              options={[
                { value: 'vessels', label: 'Registered Vessel' },
                { value: 'fishermen', label: 'Fisherman / Boat Owner' },
                { value: 'buyers', label: 'Wholesale Buyer' },
                { value: 'species', label: 'Catch Species' },
              ]}
            />
            <Select
              label="Active Record to Retire"
              value={resolvedDeactivateId}
              onChange={(e) => setDeactivateEntityId(e.target.value)}
              options={
                deactivateOptions.length > 0
                  ? deactivateOptions
                  : [{ value: '', label: 'No active records' }]
              }
            />
            <Button
              type="submit"
              variant="danger"
              loading={submitting}
              disabled={!resolvedDeactivateId}
              data-testid="clerk-deactivate-btn"
              icon={<ArchiveX className="w-4 h-4" />}
            >
              Soft-Deactivate Record
            </Button>
          </form>
        )}

        <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)] pt-1">
          <CheckCircle2 className="w-3.5 h-3.5 text-[var(--brand)] shrink-0" />
          <span>
            Changes sync immediately to all connected Weighing Terminals and Auction Pit Pads via live stream.
          </span>
        </div>
      </div>
    </Card>
  );
};
