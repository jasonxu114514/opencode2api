package bench

import "regexp"

// Outcome is the normalized result class of one request.
type Outcome string

const (
	OutcomeOK             Outcome = "ok"
	OutcomeRateLimited    Outcome = "rate_limited"
	OutcomeQuotaExhausted Outcome = "quota_exhausted"
	OutcomeUpstream5xx    Outcome = "upstream_5xx"
	OutcomeClientError    Outcome = "client_error"
	OutcomeTransport      Outcome = "transport"
	OutcomeAuth           Outcome = "auth"
	OutcomeUnknown        Outcome = "unknown"
)

// quotaMarkers mirror the verdict the clean-exit judge already trusts: the
// free tier says "Free usage limit reached" when the account quota is spent,
// as opposed to a transient per-IP rate limit.
var quotaMarkers = regexp.MustCompile(`(?i)(free usage limit|usage limit (?:reached|exceeded)|quota (?:exhausted|exceeded|reached)|insufficient_quota|usage_limit_reached)`)

var rateMarkers = regexp.MustCompile(`(?i)(too many requests|rate[ _-]?limit|slow down|try again later|temporarily rate limited)`)

// Classify turns an HTTP status and a capped body into an Outcome. A zero
// status means the request never produced a response (transport failure).
// Quota markers win over generic rate-limit markers because a quota burn must
// never be hidden by a "429" bucket.
func Classify(status int, body string) Outcome {
	switch {
	case status == 0:
		return OutcomeTransport
	case status == 401 || status == 403:
		return OutcomeAuth
	case status == 429:
		if quotaMarkers.MatchString(body) {
			return OutcomeQuotaExhausted
		}
		return OutcomeRateLimited
	case status >= 500:
		return OutcomeUpstream5xx
	case status >= 200 && status < 300:
		return OutcomeOK
	case status >= 400:
		return OutcomeClientError
	default:
		return OutcomeUnknown
	}
}

// IsError reports whether the outcome counts against the error rate.
func (o Outcome) IsError() bool {
	return o != OutcomeOK
}

// IsLimit reports whether the outcome is a quota or rate limit.
func (o Outcome) IsLimit() bool {
	return o == OutcomeQuotaExhausted || o == OutcomeRateLimited
}
