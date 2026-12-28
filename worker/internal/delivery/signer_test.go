package delivery

import "testing"

func TestSignKnownVector(t *testing.T) {
	// Vector computed independently with Node's crypto.createHmac("sha256", ...)
	// over `${timestamp}.${body}`.
	body := []byte(`{"id":"evt_1"}`)
	got := Signer{}.Sign("whsec_test_secret", 1700000000, body)
	want := "v1=248a374f50f943a28b0f6ab50faf9a7e7e29b710fa26df9fb1618b9bf8ea9c9a"
	if got != want {
		t.Fatalf("Sign() = %q, want %q", got, want)
	}
}

func TestSignIncludesTimestampInMAC(t *testing.T) {
	body := []byte(`{"a":1}`)
	a := Signer{}.Sign("secret", 1700000000, body)
	b := Signer{}.Sign("secret", 1700000001, body)
	if a == b {
		t.Fatal("signature must change when timestamp changes (replay protection)")
	}
}

func TestVerify(t *testing.T) {
	body := []byte(`{"hello":"world"}`)
	ts := int64(1700000000)
	sig := Signer{}.Sign("s3cret", ts, body)

	if !Verify("s3cret", ts, body, sig) {
		t.Fatal("expected valid signature to verify")
	}
	if Verify("wrong", ts, body, sig) {
		t.Fatal("wrong secret must not verify")
	}
	if Verify("s3cret", ts+1, body, sig) {
		t.Fatal("tampered timestamp must not verify")
	}
	if Verify("s3cret", ts, []byte(`{"hello":"mars"}`), sig) {
		t.Fatal("tampered body must not verify")
	}
	if Verify("s3cret", ts, body, "v1=deadbeef") {
		t.Fatal("garbage header must not verify")
	}
}
