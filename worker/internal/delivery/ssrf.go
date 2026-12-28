package delivery

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"syscall"
	"time"
)

var (
	// ErrSSRFBlocked means the target resolved to a disallowed address range.
	ErrSSRFBlocked = errors.New("ssrf_blocked")
	// ErrInvalidURL means the URL itself is unusable (scheme, host, DNS).
	ErrInvalidURL = errors.New("invalid_url")
)

const (
	// MaxRedirects bounds redirect chains; every hop is re-validated.
	MaxRedirects = 3
)

// awsIPv6Metadata is the AWS IMDS IPv6 endpoint (fd00:ec2::254). Always blocked.
var awsIPv6Metadata = net.ParseIP("fd00:ec2::254")

// alwaysBlockedIPv4 contains cloud metadata endpoints. These are rejected even
// when ALLOW_PRIVATE_ENDPOINTS=true (dev/e2e escape hatch).
var alwaysBlockedIPv4 = map[string]struct{}{
	"169.254.169.254": {}, // AWS / GCP / Azure / DigitalOcean metadata
	"169.254.170.2":   {}, // ECS task metadata
	"100.100.100.200": {}, // Alibaba Cloud metadata
}

// ValidateURL rejects schemes, hosts and resolved addresses that could be used
// for SSRF. It resolves DNS every time it is called — DNS can change between
// registration and delivery, which is exactly the DNS-rebinding attack.
//
// allowPrivate relaxes loopback/RFC1918/CGNAT/ULA blocking for local development
// and e2e (e.g. a receiver on the Docker network). Link-local and metadata
// ranges are ALWAYS rejected.
func ValidateURL(raw string, allowPrivate bool) error {
	u, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}
	if u.Scheme != "https" && u.Scheme != "http" {
		return fmt.Errorf("%w: unsupported scheme %q", ErrInvalidURL, u.Scheme)
	}
	if u.User != nil {
		return fmt.Errorf("%w: credentials in URL are not allowed", ErrInvalidURL)
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("%w: empty host", ErrInvalidURL)
	}

	// IP literal: no DNS involved.
	if ip := net.ParseIP(host); ip != nil {
		if isBlockedIP(ip, allowPrivate) {
			return fmt.Errorf("%w: %s", ErrSSRFBlocked, ip)
		}
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return fmt.Errorf("%w: dns_lookup: %v", ErrInvalidURL, err)
	}
	if len(ips) == 0 {
		return fmt.Errorf("%w: no addresses for %s", ErrInvalidURL, host)
	}
	for _, ip := range ips {
		if isBlockedIP(ip.IP, allowPrivate) {
			return fmt.Errorf("%w: %s resolves to %s", ErrSSRFBlocked, host, ip.IP)
		}
	}
	return nil
}

// isBlockedIP classifies an IP address. Mirrors api/src/lib/ssrf.ts.
func isBlockedIP(ip net.IP, allowPrivate bool) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		if _, ok := alwaysBlockedIPv4[v4.String()]; ok {
			return true
		}
		// All of 169.254.0.0/16 is link-local and always blocked.
		if v4[0] == 169 && v4[1] == 254 {
			return true
		}
		if allowPrivate {
			// Still never dial "this network" or multicast/broadcast.
			return v4[0] == 0 || v4[0] >= 224
		}
		if v4[0] == 0 { // 0.0.0.0/8
			return true
		}
		if v4[0] == 10 { // RFC1918
			return true
		}
		if v4[0] == 127 { // loopback
			return true
		}
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 { // CGNAT 100.64.0.0/10
			return true
		}
		if v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31 { // RFC1918
			return true
		}
		if v4[0] == 192 && v4[1] == 168 { // RFC1918
			return true
		}
		if v4[0] == 192 && v4[1] == 0 { // 192.0.0.0/24 protocol assignments
			return true
		}
		if v4[0] == 198 && (v4[1] == 18 || v4[1] == 19) { // benchmarking
			return true
		}
		if v4[0] >= 224 { // multicast + reserved + broadcast
			return true
		}
		return false
	}

	// IPv6
	if ip.Equal(awsIPv6Metadata) {
		// AWS IPv6 instance metadata endpoint — always blocked.
		return true
	}
	if ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
		// fe80::/10 and ff02::/16 — always blocked (covers v6 metadata).
		return true
	}
	if allowPrivate {
		return ip.IsUnspecified() || ip.IsMulticast()
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsUnspecified() || ip.IsMulticast()
}

// NewSSRFSafeClient returns an http.Client hardened against SSRF and DNS
// rebinding:
//
//   - The Dialer.Control hook runs AFTER DNS resolution with the concrete
//     IP:port being connected to. A hostname that resolved to a public IP during
//     ValidateURL and then re-resolved to 127.0.0.1 before connect is blocked.
//   - Redirects are capped and every redirect target is re-validated.
//   - Per-host idle connections and timeouts are bounded so one slow customer
//     cannot exhaust the pool.
func NewSSRFSafeClient(timeout time.Duration, allowPrivate bool) *http.Client {
	dialer := &net.Dialer{
		Timeout:   5 * time.Second,
		KeepAlive: 30 * time.Second,
		Control: func(network, address string, _ syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return err
			}
			ip := net.ParseIP(host)
			if ip == nil || isBlockedIP(ip, allowPrivate) {
				return fmt.Errorf("%w: dial to %s", ErrSSRFBlocked, host)
			}
			return nil
		},
	}

	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		MaxIdleConns:          200,
		MaxIdleConnsPerHost:   10,
		IdleConnTimeout:       60 * time.Second,
		DisableCompression:    false,
	}

	return &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= MaxRedirects {
				return errors.New("too_many_redirects")
			}
			return ValidateURL(req.URL.String(), allowPrivate)
		},
	}
}
