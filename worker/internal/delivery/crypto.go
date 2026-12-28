package delivery

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"errors"
	"strings"
)

const (
	encryptedPrefix = "enc:v1:"
	aesKeyBytes     = 32
	gcmNonceBytes   = 12
	gcmTagBytes     = 16
)

// DecryptSecret decrypts an endpoint signing secret produced by the Node.js
// API (api/src/lib/crypto.ts). Legacy plaintext values (no "enc:v1:" prefix)
// are returned unchanged so encryption can be rolled out without downtime.
//
// Format: enc:v1:<iv base64>:<auth tag base64>:<ciphertext base64>
func DecryptSecret(value, keyBase64 string) (string, error) {
	if !strings.HasPrefix(value, encryptedPrefix) {
		return value, nil
	}
	if keyBase64 == "" {
		return "", errors.New("secret is encrypted but SECRETS_KEY is not configured")
	}
	key, err := base64.StdEncoding.DecodeString(keyBase64)
	if err != nil || len(key) != aesKeyBytes {
		return "", errors.New("SECRETS_KEY must be base64 of exactly 32 bytes")
	}

	parts := strings.Split(strings.TrimPrefix(value, encryptedPrefix), ":")
	if len(parts) != 3 {
		return "", errors.New("malformed encrypted secret")
	}
	iv, err := base64.StdEncoding.DecodeString(parts[0])
	if err != nil || len(iv) != gcmNonceBytes {
		return "", errors.New("malformed encrypted secret: iv")
	}
	tag, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil || len(tag) != gcmTagBytes {
		return "", errors.New("malformed encrypted secret: tag")
	}
	ciphertext, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("malformed encrypted secret: ciphertext")
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCMWithNonceSize(block, gcmNonceBytes)
	if err != nil {
		return "", err
	}

	// Go's GCM expects ciphertext || tag.
	sealed := make([]byte, 0, len(ciphertext)+len(tag))
	sealed = append(sealed, ciphertext...)
	sealed = append(sealed, tag...)

	plaintext, err := gcm.Open(nil, iv, sealed, nil)
	if err != nil {
		return "", errors.New("secret_decrypt_failed: authentication error (wrong SECRETS_KEY or corrupted secret)")
	}
	return string(plaintext), nil
}
