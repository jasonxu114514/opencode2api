// Package bench is the deterministic 500 RPM evidence core for the native
// free-tier broker.
//
// It builds an open-loop request plan from a Scenario, classifies upstream
// outcomes (including the difference between a quota burn and a rate limit),
// summarizes latency, time-to-first-token, per-proxy/per-node accounting and
// client-session affinity, and turns all of that into a machine-readable JSON
// report with explicit pass/fail verdicts.
//
// Everything here is a pure function of its inputs: no wall clock, no
// network, no randomness other than a seeded splitmix64 stream. Two calls
// with the same Scenario therefore produce byte-identical plans and reports,
// which is what the CI tests pin.
package bench
