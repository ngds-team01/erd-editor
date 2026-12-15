#!/usr/bin/env bash
# 실험 3 전체 실행: 방식 A·B × 파드 8·4·2 × 3회 + B에서 HPA 1회 (약 4시간)
# A: 임의 분산 + 전체 전파, B: 제안 방식 (HAProxy 상한 1.25배), B2: B에서 상한만 2배
# B2만 따로: MODES=b2 HPA=0 bash monitoring/exp3_run.sh (약 1시간 45분)
# 사용: bash monitoring/exp3_run.sh [반복 수]
# 결과: loadtest/results/exp3-<시각>/summary.md (봇·make 출력은 logs/)
set -uo pipefail

REPS="${1:-3}"
STAGES="${STAGES:-50:180,100:180,200:180}"
PODS_LIST="${PODS_LIST:-8 4 2}"
MODES="${MODES:-a b}"
HPA="${HPA:-1}"
REST_S="${REST_S:-60}"
BOT_URL="${BOT_URL:-ws://localhost:8088/ws}"
CONTEXT="kind-erd"

cd "$(dirname "$0")/.." || exit 1

# 시작 전 점검: 4시간 돌기 전에 접속 문제를 먼저 잡음
fail() {
  echo "시작 전 점검 실패: $1"
  exit 1
}
[ -d loadtest/node_modules ] || fail "loadtest/node_modules 없음 (loadtest, client에서 npm ci)"
kubectl --context "$CONTEXT" get deploy editor >/dev/null 2>&1 || fail "클러스터 ($CONTEXT)"
kubectl --context "$CONTEXT" exec redis-0 -c redis -- redis-cli ping >/dev/null 2>&1 || fail "Redis (redis-0)"
kubectl --context "$CONTEXT" get --raw /api/v1/namespaces/default/pods/prometheus-0:9090/proxy/-/ready >/dev/null 2>&1 ||
  fail "Prometheus (prometheus-0)"
HTTP_URL="${BOT_URL/#ws:/http:}"
curl -sf "${HTTP_URL%/ws}/readyz" >/dev/null || fail "HAProxy (${HTTP_URL%/ws}/readyz)"
if [ "$HPA" = "1" ] && ! kubectl --context "$CONTEXT" get crd scaledobjects.keda.sh >/dev/null 2>&1; then
  echo "KEDA 없음: HPA 회차는 건너뜀 (make keda로 설치)"
  HPA=0
fi

OUT="loadtest/results/exp3-$(date +%Y%m%d-%H%M%S)"
LOGS="$OUT/logs"
mkdir -p "$LOGS"
RUNS="$OUT/runs.csv"
echo "name,mode,pods,rep,status,dir" > "$RUNS"
# 계획한 조건 (요약에서 빠진 회차·단계를 찾을 때 씀)
printf 'stages=%s\npods=%s\nmodes=%s\nreps=%s\n' "$STAGES" "$PODS_LIST" "$MODES" "$REPS" > "$OUT/plan.txt"
exec > >(tee -a "$OUT/run.log") 2>&1

# Ctrl+C로 멈춰도 파드 수 기록 종료
logger=""
trap '[ -n "$logger" ] && kill "$logger" 2>/dev/null' EXIT

# 단계 시간 합(초), 전체 회차 수, 예상 시간
STAGE_S=0
for s in ${STAGES//,/ }; do
  STAGE_S=$((STAGE_S + ${s#*:}))
done
SWITCHES=$(($(wc -w <<< "$PODS_LIST") * $(wc -w <<< "$MODES")))
TOTAL=$((SWITCHES * REPS))
[ "$HPA" = "1" ] && TOTAL=$((TOTAL + 1))
EST_S=$((TOTAL * (STAGE_S + 60 + REST_S) + SWITCHES * 90))
n=0

duration() {
  if [ "$1" -ge 3600 ]; then
    echo "$(($1 / 3600))시간 $(($1 % 3600 / 60))분"
  elif [ "$1" -ge 60 ]; then
    echo "$(($1 / 60))분 $(($1 % 60))초"
  else
    echo "$1초"
  fi
}

clock_after() {
  date -d "+$1 seconds" +%H:%M 2>/dev/null || date -v "+$1S" +%H:%M
}

mode_label() {
  case "$1" in
    a) echo "A" ;;
    b) echo "B 상한 1.25배" ;;
    b2) echo "B 상한 2배" ;;
  esac
}

# 방식 전환: switch_mode a 8
switch_mode() {
  printf '\n%s · 파드 %s\n' "$(mode_label "$1")" "$2"
  if ! make "exp-$1" PODS="$2" >> "$LOGS/make.log" 2>&1; then
    echo "  전환 실패 (logs/make.log)"
    tail -n 5 "$LOGS/make.log" | sed 's/^/    /'
    exit 1
  fi
}

run_bot() {
  local name=$1 mode=$2 pods=$3 rep=$4 label=$5 status dir stats="" note=""
  n=$((n + 1))
  printf '  %5s  %-3s ' "$n/$TOTAL" "$label"
  # 이전 봇 문서 기록 삭제 (남겨두면 스냅샷 워커 명령이 회차마다 늘어남)
  kubectl --context "$CONTEXT" exec redis-0 -c redis -- \
    sh -c "redis-cli --scan --pattern 'doc:loadtest-*:log' | xargs -r redis-cli del" >/dev/null 2>&1 ||
    note="   (이전 문서 삭제 실패)"
  touch "$OUT/.bot-start"
  if (cd loadtest && npm run --silent bot -- --url "$BOT_URL" --bots 3 --rate 1 --probe --stage-by docs --stages "$STAGES" --name "$name") > "$LOGS/$name.log" 2>&1; then
    status=PASS
  else
    status=FAIL
  fi
  # 이번 실행 결과 폴더 (실패하면 없음)
  dir=$(find loadtest/results -mindepth 1 -maxdepth 1 -type d -name "*-$name" -newer "$OUT/.bot-start" | sort | tail -1)
  if [ -n "$dir" ]; then
    stats=$(python3 monitoring/redis_stats.py --brief "$dir" 2>> "$LOGS/redis_stats.log") || stats="  (Redis 지표 실패)"
  fi
  echo "$name,$mode,$pods,$rep,$status,$dir" >> "$RUNS"
  if [ "$status" = PASS ]; then
    echo "PASS $stats$note"
  else
    echo "FAIL $stats   logs/$name.log$note"
  fi
  sleep "$REST_S"
}

# 맨 위 안내와 숫자 열 제목 (run_bot 출력 칸에 맞춤)
echo "실험 3 · $(date '+%m/%d %H:%M') 시작 · 총 ${TOTAL}회 · $(clock_after "$EST_S")쯤 끝"
echo "결과: $OUT"
printf '\n%18s' ''
for u in $(tr ',' '\n' <<< "$STAGES" | cut -d: -f1); do
  printf '%*s%s명' $((4 - ${#u})) '' "$u"
done
echo "   초당 Redis 작업량"

for pods in $PODS_LIST; do
  for mode in $MODES; do
    switch_mode "$mode" "$pods"
    for rep in $(seq 1 "$REPS"); do
      run_bot "exp3-$mode-p$pods-r$rep" "$mode" "$pods" "$rep" "r$rep"
    done
  done
done

# B + HPA 1회, 5초마다 파드 수(전체/준비)와 HPA 목표 파드 수 기록
if [ "$HPA" = "1" ]; then
  printf '\n%s · HPA (파드 2개에서 시작)\n' "$(mode_label b)"
  if make exp-b PODS=2 >> "$LOGS/make.log" 2>&1 && make hpa >> "$LOGS/make.log" 2>&1; then
    sleep 30
    while true; do
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        "$(kubectl --context "$CONTEXT" get deploy editor -o jsonpath='{.status.replicas}/{.status.readyReplicas}')" \
        "$(kubectl --context "$CONTEXT" get hpa keda-hpa-editor -o jsonpath='{.status.desiredReplicas}' 2>/dev/null)"
      sleep 5
    done > "$OUT/hpa-replicas.log" &
    logger=$!
    run_bot "exp3-hpa" b hpa 1 ""
    kill "$logger" 2>/dev/null
    logger=""
    make hpa-off >> "$LOGS/make.log" 2>&1
    awk '{ split($2, p, "/"); r = p[2] + 0; if (NR == 1) first = r; if (r > most) most = r }
         END { if (NR) printf "  준비된 파드 %d → 최대 %d개\n", first, most }' "$OUT/hpa-replicas.log"
  else
    echo "  준비 실패 (logs/make.log)"
  fi
fi

echo
python3 monitoring/exp3_summary.py "$OUT"
echo
echo "끝 $(date '+%m/%d %H:%M') ($(duration "$SECONDS"))"
