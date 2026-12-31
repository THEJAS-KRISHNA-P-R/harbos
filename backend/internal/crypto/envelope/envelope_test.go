package envelope

import "testing"

func TestEnvelopeCrossLanguageParityAndTamperResistance(t *testing.T) {
	const masterKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const aad = "ten-munambam:BNK-01"
	const wantPlain = "14500100998877"
	// Ciphertext encrypted by Node.js src/server/platform/crypto-envelope.ts:
	const nodeCiphertext = "v1:52fc2f8264736cb1457cd2f6:a99f721c81a7e669a0891368f06d5d48:de49e517c801ece431a80a051ca7"
	const nodeBlindIndex = "a2a9760cd602f7e7fc0db8cbbc1e07cd7186babb59b9398ba17002f5f0f36b02"

	// 1. Go must decrypt Node.js ciphertext with exact same key + AAD
	gotPlain, err := Decrypt(nodeCiphertext, masterKey, aad)
	if err != nil {
		t.Fatalf("cross-language decrypt failed: %v", err)
	}
	if gotPlain != wantPlain {
		t.Fatalf("decrypted plaintext mismatch: got %q want %q", gotPlain, wantPlain)
	}

	// 2. Wrong tenant/row AAD must fail authentication
	if _, err := Decrypt(nodeCiphertext, masterKey, "ten-other:BNK-01"); err == nil {
		t.Fatalf("expected AAD mismatch failure")
	}

	// 3. Blind index must match Node.js byte-for-byte
	gotBI, err := ComputeBlindIndex("FDRL0001450:14500100998877", masterKey)
	if err != nil {
		t.Fatal(err)
	}
	if gotBI != nodeBlindIndex {
		t.Fatalf("blind index mismatch: got %s want %s", gotBI, nodeBlindIndex)
	}

	// 4. Round-trip Go Encrypt -> Go Decrypt
	ct, err := Encrypt(wantPlain, masterKey, aad)
	if err != nil {
		t.Fatal(err)
	}
	rt, err := Decrypt(ct, masterKey, aad)
	if err != nil || rt != wantPlain {
		t.Fatalf("round-trip failed: got %q err=%v", rt, err)
	}

	// 5. IFSC, masking, and UTR helpers
	if _, err := ValidateIFSC("fdrl0001450"); err != nil {
		t.Fatalf("valid IFSC rejected: %v", err)
	}
	if _, err := ValidateIFSC("BADIFSC"); err == nil {
		t.Fatalf("invalid IFSC accepted")
	}
	if MaskBankAccountNumber("14500100998877") != "XXXXXXXXXX8877" {
		t.Fatalf("unexpected mask %q", MaskBankAccountNumber("14500100998877"))
	}
	if _, err := ValidateUTR("FDRLR2026121200012345"); err != nil {
		t.Fatalf("valid UTR rejected: %v", err)
	}

	// 6. V2 HKDF-SHA512 per-message key round-trip, uniqueness, and AAD tamper rejection
	v2a, err := EncryptV2(wantPlain, masterKey, aad)
	if err != nil {
		t.Fatalf("EncryptV2 a: %v", err)
	}
	v2b, err := EncryptV2(wantPlain, masterKey, aad)
	if err != nil {
		t.Fatalf("EncryptV2 b: %v", err)
	}
	if v2a == v2b {
		t.Fatal("expected distinct v2 ciphertexts (unique salt + IV per message)")
	}
	decV2, err := Decrypt(v2a, masterKey, aad)
	if err != nil || decV2 != wantPlain {
		t.Fatalf("Decrypt v2 failed: got %q err=%v", decV2, err)
	}
	if _, err := Decrypt(v2a, masterKey, "ten-other:BNK-01"); err == nil {
		t.Fatal("expected v2 AAD mismatch rejection")
	}

	// 7. V2 HMAC-SHA512 blind index (domain-separated subkey, 128 hex chars)
	biV2, err := ComputeBlindIndexV2("FDRL0001450:14500100998877", masterKey)
	if err != nil || len(biV2) != 128 {
		t.Fatalf("unexpected v2 blind index len=%d err=%v", len(biV2), err)
	}
}
