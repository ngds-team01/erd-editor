#!/usr/bin/env python3
# 실험 3 결과 요약: runs.csv의 PASS 회차들을 방식·파드 수·접속자별로 평균, 감소율은 A 대비
# 사용: python3 monitoring/exp3_summary.py loadtest/results/exp3-<시각> [B2를 따로 돌린 폴더]
# 결과: 마지막 폴더에 summary.csv, summary.md
import csv
import json
import os
import sys
import unicodedata
from collections import defaultdict
from datetime import datetime

# runs.csv의 dir은 저장소 기준 경로
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

MODES = {"a": "A", "b": "B 1.25배", "b2": "B 2배"}
# 성공 기준 5: 이 파드 수의 모든 단계에서 초당 Redis 작업량(contracts 7.3)이 A보다 50% 이상 줄어야 함
TARGET_PODS = (4, 8)
# redis.csv에서 가져올 값
REDIS = [
    "redis_ops_per_s", "redis_commands_per_s", "redis_cpu_percent", "redis_net_out_kb_per_s",
    "shared_ratio", "pods_per_doc", "conn_imbalance", "editor_cpu_cores", "editor_cpu_max_pod",
]
# stages.csv·summary.csv에서 가져올 값
LOADTEST = ["update_p95_ms", "over_limit", "actions_per_s", "busy"]
# 계산 값: 편집 1회당 Redis 작업량 (A·B의 편집 수가 다를 때 비교용)
DERIVED = ["ops_per_action"]


def read_csv(path):
    if not os.path.exists(path):
        return []
    with open(path, newline="") as f:
        return list(csv.DictReader(f))


def read_plan(run_dir):
    # exp3_run.sh가 남긴 계획한 조건, 없으면 None (그때는 실제 결과에서 조건을 모음)
    path = os.path.join(run_dir, "plan.txt")
    if not os.path.exists(path):
        return None
    with open(path) as f:
        plan = dict(line.strip().split("=", 1) for line in f if "=" in line)
    return {
        "users": [int(stage.split(":")[0]) for stage in plan["stages"].split(",")],
        "pods": [int(pods) for pods in plan["pods"].split()],
        "modes": plan["modes"].split(),
        "reps": int(plan["reps"]),
    }


def num(text):
    try:
        return float(text)
    except (TypeError, ValueError):
        return None


def mean(values):
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def fmt(value, digits=1):
    return "-" if value is None else f"{value:.{digits}f}"


def pct(value):
    return "-" if value is None else f"{value * 100:.0f}%"


def reduction(a, b):
    return None if a in (None, 0) or b is None else (a - b) / a * 100


def timestamp(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


def width(text):
    # 한글은 터미널에서 두 칸
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def table(header, rows):
    sizes = [max(width(str(cell)) for cell in column) for column in zip(header, *rows)]
    return [
        "  " + "  ".join(" " * (size - width(str(cell))) + str(cell) for cell, size in zip(line, sizes))
        for line in [header] + rows
    ]


def markdown(header, rows):
    return ["| " + " | ".join(header) + " |", "|" + " --- |" * len(header)] + ["| " + " | ".join(map(str, row)) + " |" for row in rows]


def collect(runs):
    # 평균은 PASS 회차만 (실패 회차는 연결이 끊겨 작업량이 줄면 감소율이 부풀 수 있음)
    groups = defaultdict(lambda: defaultdict(list))
    # (방식, 파드 수) → [PASS 회차, 실행한 회차, Redis 지표까지 모인 회차], 결과 폴더 없이 실패한 회차도 셈
    counts = defaultdict(lambda: [0, 0, 0])
    for run in runs:
        if run["pods"] == "hpa":
            continue
        count = counts[(run["mode"], int(run["pods"]))]
        count[1] += 1
        if run["status"] != "PASS" or not run["dir"]:
            continue
        count[0] += 1
        run_dir = os.path.join(ROOT, run["dir"])
        summary = (read_csv(os.path.join(run_dir, "summary.csv")) or [{}])[0]
        redis_rows = {row["stage"]: row for row in read_csv(os.path.join(run_dir, "redis.csv"))}
        stages = read_csv(os.path.join(run_dir, "stages.csv"))
        # 봇이 PASS여도 Prometheus 조회가 실패하면 redis.csv가 비어 있음
        if stages and all(num(redis_rows.get(stage["stage"], {}).get("redis_ops_per_s")) is not None for stage in stages):
            count[2] += 1
        for stage in stages:
            group = groups[(run["mode"], int(run["pods"]), int(stage["users"]))]
            redis_row = redis_rows.get(stage["stage"], {})
            for name in REDIS:
                group[name].append(num(redis_row.get(name)))
            group["update_p95_ms"].append(num(stage.get("update_p95_ms")))
            group["over_limit"].append(1.0 if stage.get("over_limit") == "true" else 0.0)
            group["actions_per_s"].append(num(stage.get("actions_per_s")))
            group["busy"].append(num(summary.get("event_loop_utilization")))
            ops, actions = num(redis_row.get("redis_ops_per_s")), num(stage.get("actions_per_s"))
            group["ops_per_action"].append(ops / actions if ops is not None and actions else None)
    averages = {key: {name: mean(values) for name, values in group.items()} for key, group in groups.items()}
    return averages, counts


def hpa_rows(out_dir, runs):
    hpa_run = next((run for run in runs if run["pods"] == "hpa" and run["dir"]), None)
    log_path = os.path.join(out_dir, "hpa-replicas.log")
    if not hpa_run or not os.path.exists(log_path):
        return []
    # 로그 한 줄: <UTC 시각> <전체>/<준비> <HPA 목표>
    samples = []
    with open(log_path) as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 2 and "/" in parts[1]:
                ready = parts[1].split("/")[1]
                desired = parts[2] if len(parts) > 2 else ""
                samples.append((timestamp(parts[0]), int(ready) if ready.isdigit() else 0, int(desired) if desired.isdigit() else None))
    run_dir = os.path.join(ROOT, hpa_run["dir"])
    stages = read_csv(os.path.join(run_dir, "stages.csv"))
    # 1단계 봇은 실행 시작(settings.json의 startedAt)부터 붙음
    try:
        with open(os.path.join(run_dir, "settings.json")) as f:
            run_start = timestamp(json.load(f)["startedAt"])
    except (OSError, KeyError, ValueError):
        run_start = None
    rows = []
    for index, stage in enumerate(stages):
        # 2단계부터는 앞 단계가 끝나자마자 붙기 시작함 (단계 구간은 다 붙은 뒤부터라 그보다 늦음)
        if index:
            start = float(stages[index - 1]["ended_at_ms"]) / 1000
        else:
            start = float(stage["started_at_ms"]) / 1000 if run_start is None else run_start
        end = float(stage["ended_at_ms"]) / 1000
        inside = [s for s in samples if start <= s[0] <= end]
        if not inside:
            continue
        # 기준값: 봇이 붙기 직전 마지막 기록 (없으면 구간 첫 기록)
        before = [s for s in samples if s[0] <= start]
        base = before[-1] if before else inside[0]
        base_desired = next((s[2] for s in [base] + inside if s[2] is not None), None)
        decided = next((s for s in inside if base_desired is not None and s[2] is not None and s[2] > base_desired), None)
        # 목표 파드 수: 단계 안에서 HPA가 정한 가장 큰 값, 준비된 파드가 그만큼 된 첫 시점
        reached = None
        if decided is not None:
            target = max(s[2] for s in inside if s[2] is not None)
            reached = next((s for s in inside if s[0] >= decided[0] and s[1] >= target), None)
        rows.append([
            stage["stage"], stage["users"], base[1], inside[-1][1],
            "-" if decided is None else f"{decided[0] - start:.0f}초 ({decided[2]}개)",
            "-" if reached is None else f"{reached[0] - start:.0f}초 ({reached[1]}개)",
        ])
    return rows


def main():
    dirs = sys.argv[1:]
    if not dirs or not all(os.path.isdir(d) for d in dirs):
        sys.exit("사용: python3 monitoring/exp3_summary.py loadtest/results/exp3-<시각> [B2를 따로 돌린 폴더]")
    out_dir = dirs[-1]
    runs = [run for d in dirs for run in read_csv(os.path.join(d, "runs.csv"))]
    groups, counts = collect(runs)

    # 계획한 회차 수: (방식, 파드 수) → 회차 (빠진 회차만 다른 폴더로 다시 돌릴 수 있어 더하지 않고 큰 값)
    plans = [plan for plan in (read_plan(d) for d in dirs) if plan]
    planned = defaultdict(int)
    for plan in plans:
        for mode in plan["modes"]:
            for pods in plan["pods"]:
                planned[(mode, pods)] = max(planned[(mode, pods)], plan["reps"])

    # 표의 줄은 계획한 조건 + 실제 결과 (빠진 단계·실패한 조건도 "-"로 남김)
    keys = set(counts) | set(planned)
    modes = [m for m in MODES if any(mode == m for mode, _ in keys)]
    compared = [m for m in modes if m != "a"]
    pods_list = sorted({pods for _, pods in keys})
    users_list = sorted({users for plan in plans for users in plan["users"]} | {users for _, _, users in groups})
    pods_users = [(pods, users) for pods in pods_list for users in users_list]
    order = " / ".join(MODES[m] for m in modes)

    def get(mode, pods, users, name):
        return groups.get((mode, pods, users), {}).get(name)

    def run_counts(mode, pods):
        # (PASS 회차, 계획 회차), 계획이 없으면 실행한 회차
        done, ran, _ = counts.get((mode, pods), (0, 0, 0))
        return done, max(ran, planned.get((mode, pods), 0))

    def passed(mode, pods):
        done, total = run_counts(mode, pods)
        return "-" if not total else f"{done}/{total}"

    def redis_runs(mode, pods):
        return counts.get((mode, pods), (0, 0, 0))[2]

    def cut(mode, pods, users, name="redis_ops_per_s"):
        return reduction(get("a", pods, users, name), get(mode, pods, users, name))

    def cut_text(mode, pods, users):
        value = cut(mode, pods, users)
        return "-" if value is None else f"{value:.1f}%"

    def cells(pods, users, name, show):
        # 한 칸에 방식별 값을 A / B 1.25배 / B 2배 순서로
        return " / ".join(show(get(m, pods, users, name)) for m in modes)

    columns = ["mode", "pods", "users", "passed_runs", "runs", "redis_runs"] + REDIS + LOADTEST + DERIVED
    with open(os.path.join(out_dir, "summary.csv"), "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(columns)
        for mode in modes:
            for pods, users in pods_users:
                if (mode, pods) in keys:
                    writer.writerow([mode, pods, users, *run_counts(mode, pods), redis_runs(mode, pods)]
                                    + [fmt(get(mode, pods, users, name), 3) for name in REDIS + LOADTEST + DERIVED])

    names = ", ".join(os.path.basename(os.path.normpath(d)) for d in dirs)
    md = [f"# 실험 3 결과 ({names})", "", f"PASS 회차 평균. 칸 안의 값은 {order} 순서, 감소율 = (A - B) / A", ""]

    # 1. 성공 기준 5: 초당 Redis 작업량 (중간보고서와 같은 기준)
    rows = [[pods, users,
             cells(pods, users, "redis_ops_per_s", fmt),
             cells(pods, users, "actions_per_s", fmt),
             cells(pods, users, "ops_per_action", fmt)] + [cut_text(m, pods, users) for m in compared]
            for pods, users in pods_users]
    md += ["## Redis 작업량 (성공 기준 5)", "", "작업량 = pubsub_in + pubsub_out + xadd (contracts 7.3), 편집당 작업량 = 작업량 / 편집 수 (커서 등 모든 메시지가 들어가므로 A·B 비교용)", ""]
    md += markdown(["파드", "접속자", "작업량/s", "편집/s", "편집당 작업량", *[f"{MODES[m]} 감소율" for m in compared]], rows) + [""]
    # 파드 4·8의 계획한 모든 단계가 측정돼야 달성, 하나라도 50% 아래면 미달
    required = [(pods, users) for pods in TARGET_PODS for users in users_list]
    results = {}
    for m in compared:
        values = [cut(m, pods, users) for pods, users in required]
        measured = [v for v in values if v is not None]
        missing = len(values) - len(measured)
        if measured and min(measured) < 50:
            results[m] = "미달"
            detail = f"감소율 최소 {min(measured):.1f}%"
        elif measured and not missing:
            results[m] = "달성"
            detail = f"감소율 최소 {min(measured):.1f}%, 최대 {max(measured):.1f}%"
        elif measured:
            results[m] = "판정 보류"
            detail = f"{len(values)}개 조건 중 {missing}개 측정 안 됨, 측정된 조건은 최소 {min(measured):.1f}%"
        else:
            results[m] = "판정 불가"
            detail = "측정값 없음"
        md.append(f"- 성공 기준 5 ({MODES[m]}): {results[m]} ({detail})")
        # 참고: Redis 쪽에서 잰 값(redis_exporter)의 감소율
        notes = []
        for label, name in [("명령 수", "redis_commands_per_s"), ("송신량", "redis_net_out_kb_per_s")]:
            cuts = [c for c in (cut(m, pods, users, name) for pods, users in required) if c is not None]
            if cuts:
                notes.append(f"{label} {min(cuts):.1f}~{max(cuts):.1f}%")
        if notes:
            md.append("  - 참고 (redis_exporter로 잰 감소율): " + ", ".join(notes))
    # 계획보다 PASS 회차가 적은 조건 (평균에 쓴 회차가 적음)
    short = [f"{MODES[m]} 파드 {pods} ({passed(m, pods)})" for m in modes for pods in pods_list
             if run_counts(m, pods)[0] < run_counts(m, pods)[1]]
    if short:
        md.append("- 주의: PASS 회차가 계획보다 적음: " + ", ".join(short))
    # PASS인데 Redis 지표가 빠진 회차 (Prometheus에 기록은 남아 있어 나중에 다시 모을 수 있음)
    no_redis = [f"{MODES[m]} 파드 {pods} ({redis_runs(m, pods)}/{run_counts(m, pods)[0]})" for m in modes for pods in pods_list
                if redis_runs(m, pods) < run_counts(m, pods)[0]]
    if no_redis:
        md.append("- 주의: Redis 지표가 빠진 PASS 회차 (redis_stats.py로 다시 모은 뒤 요약 재실행): " + ", ".join(no_redis))

    # 2. Redis 세부
    rows = [[pods, users,
             cells(pods, users, "redis_commands_per_s", fmt),
             cells(pods, users, "redis_cpu_percent", fmt),
             cells(pods, users, "redis_net_out_kb_per_s", fmt)] for pods, users in pods_users]
    md += ["", "## Redis 세부", ""] + markdown(["파드", "접속자", "명령/s (redis_exporter, 참고)", "CPU (%)", "송신 (KB/s)"], rows)

    # 3. 배치·부하 분산: 문서가 몇 파드에 걸쳤는지, 연결·CPU가 한 파드에 얼마나 몰렸는지
    rows = [[pods, users,
             cells(pods, users, "pods_per_doc", fmt),
             cells(pods, users, "shared_ratio", lambda v: fmt(v, 2)),
             cells(pods, users, "conn_imbalance", lambda v: fmt(v, 2)),
             cells(pods, users, "editor_cpu_max_pod", lambda v: fmt(v, 2))] for pods, users in pods_users]
    md += ["", "## 배치 · 부하 분산", ""] + markdown(
        ["파드", "접속자", "문서당 파드 수", "SHARED 비율", "파드 연결 최대/평균", "가장 바쁜 파드 CPU (코어)"], rows)

    # 4. 지연·수렴 (PASS 회차는 결과 폴더 없이 실패한 회차까지 센 값)
    rows = [[pods, users,
             cells(pods, users, "update_p95_ms", fmt),
             cells(pods, users, "over_limit", pct),
             " / ".join(passed(m, pods) for m in modes)] for pods, users in pods_users]
    md += ["", "## 지연 · 수렴", ""] + markdown(["파드", "접속자", "update p95 (ms)", "기준 초과 비율", "PASS 회차"], rows)

    hpa = []
    for d in dirs:
        hpa = hpa or hpa_rows(d, read_csv(os.path.join(d, "runs.csv")))
    if hpa:
        status = next(run["status"] for run in runs if run["pods"] == "hpa" and run["dir"])
        md += ["", f"## HPA (B 1.25배, 파드 2개에서 시작, {status})", "", "시점은 그 단계 봇이 붙기 시작한 때부터, 괄호는 그때 파드 수", ""]
        md += markdown(["단계", "접속자", "시작 파드", "끝 파드", "늘리기 결정", "목표 파드 준비"], hpa)

    md_path = os.path.join(out_dir, "summary.md")
    with open(md_path, "w") as f:
        f.write("\n".join(md) + "\n")

    if "a" not in modes:
        print("A 결과가 없어 감소율을 구할 수 없음. A·B 폴더와 같이 넣어 다시 실행:")
        print(f"  python3 monitoring/exp3_summary.py <A·B 폴더> {out_dir}")
        return

    # 터미널에는 감소율 표만 (칸마다 B 1.25배 / B 2배)
    rows = []
    for pods in reversed(pods_list):
        row = [pods]
        for users in users_list:
            parts = [cut(m, pods, users) for m in compared]
            row.append(" / ".join("-" if r is None else f"{r:.0f}%" for r in parts))
        rows.append(row)
    print("초당 Redis 작업량 감소율 (A 대비, " + " / ".join(MODES[m] for m in compared) + ", PASS 회차 평균)")
    print("\n".join(table(["파드"] + [f"{u}명" for u in users_list], rows)))
    verdicts = ", ".join(f"{MODES[m]} {results[m]}" for m in compared)
    print(f"성공 기준 5 (파드 4·8 모든 단계에서 50% 이상): {verdicts}")
    if short:
        print(f"주의: PASS 회차가 계획보다 적은 조건 {len(short)}개")
    if no_redis:
        print(f"주의: Redis 지표가 빠진 PASS 회차가 있는 조건 {len(no_redis)}개")
    print(f"자세히: {md_path}")


if __name__ == "__main__":
    main()
