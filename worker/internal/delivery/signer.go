package delivery

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// Signer implements the versioned HMAC-SHA256 webhook signature scheme:
//
//	signed payload = "<unix timestamp>.<raw request body>"
//	header value   = "v1=" + hex(HMAC-SHA256(secret, signed payload))
//
// Including the timestamp inside the MAC prevents replay of old payloads.
// Versioning the header ("v1=") allows a future algorithm migration without
// breaking customer verification code.
type Signer struct{}

// Sign returns the versioned signature header value for a payload.
func Sign(secret string, timestamp int64, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	fmt.Fprintf(mac, "%d.", timestamp)
	mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

// Sign returns the versioned signature header value for a payload.
func (Signer) Sign(secret string, timestamp int64, body []byte) string {
	return Sign(secret, timestamp, body)
}

// Verify checks a signature header in constant time. Customers should use the
// equivalents of this function (see README) with a timestamp tolerance of 5 min.
func Verify(secret string, timestamp int64, body []byte, header string) bool {
	expected := Sign(secret, timestamp, body)
	return hmac.Equal([]byte(expected), []byte(header))
}
