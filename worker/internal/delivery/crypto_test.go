package delivery

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"strings"
	"testing"
)

// testKey is base64 of 32 bytes (the same bytes as the dev fallback key).
const testKey = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

// encryptForTest mirrors api/src/lib/crypto.ts: enc:v1:<iv>:<tag>:<ciphertext>.
func encryptForTest(t *testing.T, keyB64, plaintext string) string {
	t.Helper()
	key, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil {
		t.Fatalf("decode key: %v", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatalf("aes: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("gcm: %v", err)
	}
	iv := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(iv); err != nil {
		t.Fatalf("rand: %v", err)
	}
	sealed := gcm.Seal(nil, iv, []byte(plaintext), nil)
	ct := sealed[:len(sealed)-gcm.Overhead()]
	tag := sealed[len(sealed)-gcm.Overhead():]
	return fmt.Sprintf("enc:v1:%s:%s:%s",
		base64.StdEncoding.EncodeToString(iv),
		base64.StdEncoding.EncodeToString(tag),
		base64.StdEncoding.EncodeToString(ct),
	)
}

func TestDecryptSecretRoundTrip(t *testing.T) {
	plaintext := "whsec_0123456789abcdef"
	enc := encryptForTest(t, testKey, plaintext)
	if !strings.HasPrefix(enc, "enc:v1:") {
		t.Fatalf("unexpected ciphertext format: %q", enc)
	}
	got, err := DecryptSecret(enc, testKey)
	if err != nil {
		t.Fatalf("DecryptSecret: %v", err)
	}
	if got != plaintext {
		t.Fatalf("got %q, want %q", got, plaintext)
	}
}

func TestDecryptSecretPlaintextPassthrough(t *testing.T) {
	got, err := DecryptSecret("whsec_legacy_plaintext", testKey)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "whsec_legacy_plaintext" {
		t.Fatalf("got %q", got)
	}
}

func TestDecryptSecretTamperedFails(t *testing.T) {
	enc := encryptForTest(t, testKey, "whsec_secret")
	parts := strings.Split(strings.TrimPrefix(enc, "enc:v1:"), ":")
	ct, _ := base64.StdEncoding.DecodeString(parts[2])
	ct[0] ^= 0xff
	tampered := fmt.Sprintf("enc:v1:%s:%s:%s", parts[0], parts[1], base64.StdEncoding.EncodeToString(ct))
	if _, err := DecryptSecret(tampered, testKey); err == nil {
		t.Fatal("expected tampered ciphertext to fail authentication")
	}
}

func TestDecryptSecretWrongKeyFails(t *testing.T) {
	enc := encryptForTest(t, testKey, "whsec_secret")
	otherKey := base64.StdEncoding.EncodeToString([]byte("ffffffffffffffffffffffffffffffff"))
	if _, err := DecryptSecret(enc, otherKey); err == nil {
		t.Fatal("expected wrong key to fail authentication")
	}
}

func TestDecryptSecretRequiresValidKey(t *testing.T) {
	enc := encryptForTest(t, testKey, "whsec_secret")
	if _, err := DecryptSecret(enc, ""); err == nil {
		t.Fatal("expected error with empty key")
	}
	if _, err := DecryptSecret(enc, "bm90LWEtMzItYnl0ZS1rZXk="); err == nil {
		t.Fatal("expected error with short key")
	}
}

func TestDecryptSecretMalformed(t *testing.T) {
	cases := []string{
		"enc:v1:onlyonepart",
		"enc:v1:YQ==:Yg==:Yw==",       // wrong iv length
		"enc:v1:notbase64!:Yg==:Yw==", // invalid base64
		"enc:v1:::",                  // empty parts
	}
	for _, c := range cases {
		if _, err := DecryptSecret(c, testKey); err == nil {
			t.Errorf("expected malformed secret %q to error", c)
		}
	}
}
