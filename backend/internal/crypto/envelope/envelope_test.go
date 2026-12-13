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
}
