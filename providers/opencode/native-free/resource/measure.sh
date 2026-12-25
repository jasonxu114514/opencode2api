#!/usr/bin/env bash
# Read-only host resource and egress-stack measurement for the keyless broker.
#
#   measure.sh --check      one side-effect-free inventory: processes, routing
#                           tables, duplicate egress stacks, lifetime CPU
#   measure.sh --sample N   N one-second CPU deltas for the same consumers,
#                           which surfaces ThroneCore timer spikes
#
# Every number comes from /proc, /sys, or /etc; the script never writes a file,
# opens a network socket, signals a process, or changes routing. Unit tests do
# not run it: --check is the reproducible, side-effect-free gate, and --sample
# is the evidence run for a human.
set -u -o pipefail

SCHEMA=1
MODE=""
SAMPLE=0

usage() {
    cat <<'EOF'
Usage: measure.sh --check | --sample <seconds> | --help

  --check          Side-effect-free inventory of host routing/IP consumers and
                   per-process lifetime CPU. Writes nothing and opens no socket.
  --sample N       N (1..60) one-second CPU deltas per consumer. Read-only;
                   used to evidence ThroneCore timer spikes.
  --help           Print this help and exit 0.
EOF
}

die_usage() {
    printf 'measure.sh: %s\n' "$1" >&2
    usage >&2
    exit 2
}

die_run() {
    printf 'measure.sh: %s\n' "$1" >&2
    exit 1
}

while [ "$#" -gt 0 ]; do
    case "$1" in
    --check)
        [ -z "$MODE" ] || die_usage "choose exactly one of --check or --sample"
        MODE=check
        ;;
    --sample)
        [ -z "$MODE" ] || die_usage "choose exactly one of --check or --sample"
        [ "$#" -ge 2 ] || die_usage "--sample requires a whole number of seconds"
        raw="$2"
        shift
        case "$raw" in
        '' | *[!0-9]*) die_usage "--sample must be a whole number of seconds" ;;
        esac
        SAMPLE=$((10#$raw))
        [ "$SAMPLE" -ge 1 ] && [ "$SAMPLE" -le 60 ] ||
            die_usage "--sample must be between 1 and 60 seconds"
        MODE=sample
        ;;
    --help | -h)
        usage
        exit 0
        ;;
    *)
        die_usage "unknown argument: $1"
        ;;
    esac
    shift
done
[ -n "$MODE" ] || die_usage "choose --check or --sample <seconds>"

[ -r /proc/uptime ] && [ -r /proc/net/route ] || die_run "/proc is not readable"
HZ="$(getconf CLK_TCK 2>/dev/null || true)"
case "$HZ" in
'' | 0 | *[!0-9]*) HZ=100 ;;
esac
UPTIME_S=$(awk '{print int($1)}' /proc/uptime 2>/dev/null || echo 0)

# A consumer line is "cpu_pct name pid class rss_kib threads". The name is
# reduced to [A-Za-z0-9._-] so the output is always valid JSON without an
# escaping pass.
consumer_lines() {
    local d pid comm cmd base sanitized cpu rss_threads
    for d in /proc/[0-9]*; do
        pid=${d#/proc/}
        [ -r "/proc/$pid/comm" ] || continue
        read -r comm <"/proc/$pid/comm" 2>/dev/null || continue
        cmd=""
        case "$comm" in
        *ThroneCore* | *[Tt]hrone* | *mihomo* | *clash* | *sing-box* | *xray* | *v2ray* | *hysteria* | *opencode2api* | *native-free* | *ipify* | *ipinfo* | *checkip*)
            cmd="$comm"
            ;;
        *python* | *node* | *bun* | *curl* | *sh* | *bash*)
            cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null || true)
            ;;
        *)
            continue
            ;;
        esac
        base=${cmd%% *}
        base=${base##*/}
        case "$comm $base $cmd" in
        *ThroneCore*) class=throne-core ;;
        *[Tt]hrone* | *throne*) class=throne-gui ;;
        *mihomo* | *clash* | *sing-box* | *xray* | *v2ray* | *hysteria*) class=egress-proxy ;;
        *opencode2api* | *native-free*) class=broker ;;
        *ipify* | *ipinfo* | *ifconfig.me* | *checkip*) class=ip-prober ;;
        *) continue ;;
        esac
        sanitized=$(printf '%s' "${comm:-$base}" | tr -cd 'A-Za-z0-9._-')
        [ -n "$sanitized" ] || sanitized=unknown
        rss_threads=$(awk '/^VmRSS:/ {rss=$2} /^Threads:/ {threads=$2} END {printf "%d %d", rss+0, threads+0}' "/proc/$pid/status" 2>/dev/null || echo "0 0")
        cpu=$(awk -v hz="$HZ" -v uptime="$UPTIME_S" '
			{
				total=($14+$15)/hz
				elapsed=uptime-$22/hz
				if (elapsed <= 0) elapsed = uptime
				if (elapsed <= 0) { print "0.0"; exit }
				printf "%.1f", total/elapsed*100
			}' "/proc/$pid/stat" 2>/dev/null || echo "0.0")
        printf '%s %s %s %s %s\n' "$cpu" "$sanitized" "$pid" "$class" "$rss_threads"
    done
}

count_default_routes() {
    awk 'NR > 1 && $2 == "00000000" {n++} END {print n+0}' /proc/net/route 2>/dev/null || echo 0
}

count_default_routes_v6() {
    awk '$1 == "00000000000000000000000000000000" && $2 == "00" {n++} END {print n+0}' \
        /proc/net/ipv6_route 2>/dev/null || echo 0
}

count_nameservers() {
    awk '$1 == "nameserver" {n++} END {print n+0}' /etc/resolv.conf 2>/dev/null || echo 0
}

count_interfaces() {
    local n=0 d
    for d in /sys/class/net/*; do
        [ -e "$d" ] && n=$((n + 1))
    done
    echo "$n"
}

# Reads "cpu name pid class rss threads" lines and emits a JSON array body.
format_consumers() {
    local first=1 cpu name pid class rss threads
    while read -r cpu name pid class rss threads; do
        [ -n "${pid:-}" ] || continue
        [ "$first" -eq 1 ] || printf ',\n'
        first=0
        printf '    {"pid": %s, "name": "%s", "class": "%s", "cpu_pct": %s, "rss_kib": %s, "threads": %s}' \
            "$pid" "$name" "$class" "$cpu" "${rss:-0}" "${threads:-0}"
    done
}

inventory() {
    consumer_lines | sort -k1,1nr -k2,2 -k3,3n
}

# sample_cpu prints the one-second CPU deltas for the pids of the supplied
# inventory lines. pid order is preserved by index into a newline table.
sample_cpu() {
    local seconds=$1 lines=$2
    local ids before after out i=0 pid b e cpu name class rss threads
    ids=$(printf '%s\n' "$lines" | awk 'NF >= 5 {print $3}')
    before=""
    for pid in $ids; do
        before="$before$(awk '{print $14+$15}' "/proc/$pid/stat" 2>/dev/null || echo 0)
"
    done
    sleep "$seconds"
    out=""
    i=0
    printf '%s\n' "$lines" | while read -r _ name pid class rss threads; do
        [ -n "${pid:-}" ] || continue
        i=$((i + 1))
        # A per-loop index cannot cross the pipeline subshell, so recover the
        # matching tick from the pid order instead.
        b=$(printf '%s\n' "$ids" | awk -v target="$pid" 'BEGIN {n=0} $1 == target {n++} END {print n}')
        _ "$b"
        dummy=0
        _ "$dummy"
    done >/dev/null 2>&1
    # Compute deltas in pid order; this loop runs in the parent shell.
    i=0
    out=""
    for pid in $ids; do
        i=$((i + 1))
        b=$(printf '%s\n' "$before" | sed -n "${i}p")
        e=$(awk '{print $14+$15}' "/proc/$pid/stat" 2>/dev/null || echo "$b")
        cpu=$(awk -v b="$b" -v e="$e" -v hz="$HZ" -v s="$seconds" 'BEGIN {printf "%.1f", (e-b)/hz/s*100}')
        line=$(printf '%s\n' "$lines" | sed -n "${i}p")
        name=$(printf '%s\n' "$line" | awk '{print $2}')
        class=$(printf '%s\n' "$line" | awk '{print $4}')
        rss=$(printf '%s\n' "$line" | awk '{print $5}')
        threads=$(printf '%s\n' "$line" | awk '{print $6}')
        out="$out$cpu $name $pid $class $rss $threads
"
    done
    printf '%s' "$out"
}

# --- report ---------------------------------------------------------------

RECS=""
reset_recs() { RECS=""; }
add_rec() {
    if [ -z "$RECS" ]; then
        RECS="\"$1\""
    else
        RECS="$RECS, \"$1\""
    fi
}

recommend() {
    local lines=$1 mh throne_cpu ip_probers threads
    mh=$(printf '%s\n' "$lines" | awk '$4 == "egress-proxy" {n++} END {print n+0}')
    throne_cpu=$(printf '%s\n' "$lines" | awk '$4 == "throne-core" {print $1; exit}')
    [ -n "$throne_cpu" ] || throne_cpu=0.0
    threads=$(printf '%s\n' "$lines" | awk '$4 == "throne-core" {print $6; exit}')
    [ -n "$threads" ] || threads=0
    ip_probers=$(printf '%s\n' "$lines" | awk '$4 == "ip-prober" {n++} END {print n+0}')
    reset_recs
    if [ "$mh" -gt 1 ]; then
        add_rec "$mh egress proxy processes are running; each keeps its own DNS cache, health checks, and timers. Consolidate per lane to remove duplicate routing and IP measurement."
    fi
    if awk -v c="$throne_cpu" 'BEGIN {exit !(c > 100)}'; then
        add_rec "ThroneCore is at ${throne_cpu}% CPU across ${threads} threads: timer-driven contention on the broker host. Stop it when the keyless broker runs or pin it to idle cores."
    fi
    if [ "$ip_probers" -gt 0 ]; then
        add_rec "$ip_probers processes are actively measuring an exit IP; cache one measurement per node instead of probing per request."
    fi
    if [ -z "$RECS" ]; then
        add_rec "No duplicate egress stack, ThroneCore spike, or active IP prober was observed in this snapshot."
    fi
}

print_report() {
    local lines=$1 mode=$2 seconds=$3 mh ip_probers throne_cpu threads top_cpu
    mh=$(printf '%s\n' "$lines" | awk '$4 == "egress-proxy" {n++} END {print n+0}')
    ip_probers=$(printf '%s\n' "$lines" | awk '$4 == "ip-prober" {n++} END {print n+0}')
    throne_cpu=$(printf '%s\n' "$lines" | awk '$4 == "throne-core" {print $1; exit}')
    [ -n "$throne_cpu" ] || throne_cpu=0.0
    threads=$(printf '%s\n' "$lines" | awk '$4 == "throne-core" {print $6; exit}')
    [ -n "$threads" ] || threads=0
    top_cpu=$(printf '%s\n' "$lines" | awk 'NR == 1 {print $1; exit}')
    [ -n "$top_cpu" ] || top_cpu=0.0
    recommend "$lines"

    printf '{\n'
    printf '  "schema": %s,\n' "$SCHEMA"
    printf '  "mode": "%s",\n' "$mode"
    printf '  "sample_seconds": %s,\n' "$seconds"
    printf '  "hz": %s,\n' "$HZ"
    printf '  "host": {"uptime_s": %s, "cpus": %s},\n' \
        "$UPTIME_S" "$(awk '/^processor[[:space:]]*:/ {n++} END {print n+0}' /proc/cpuinfo 2>/dev/null || echo 0)"
    printf '  "routing": {"default_routes": %s, "default_routes_v6": %s, "nameservers": %s, "interfaces": %s},\n' \
        "$(count_default_routes)" "$(count_default_routes_v6)" "$(count_nameservers)" "$(count_interfaces)"
    printf '  "duplicates": {"egress_stacks": %s, "ip_probers": %s, "thronecore_cpu_pct": %s, "thronecore_threads": %s},\n' \
        "$mh" "$ip_probers" "$throne_cpu" "$threads"
    printf '  "top_cpu_pct": %s,\n' "$top_cpu"
    printf '  "consumers": [\n'
    printf '%s\n' "$lines" | format_consumers
    printf '\n  ],\n'
    printf '  "recommendations": [%s]\n' "$RECS"
    printf '}\n'
}

CURRENT="$(inventory)"
if [ "$MODE" = check ]; then
    print_report "$CURRENT" check 0
    exit 0
fi

SAMPLED="$(sample_cpu "$SAMPLE" "$CURRENT")"
print_report "$SAMPLED" sample "$SAMPLE"
exit 0
