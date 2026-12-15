#!/usr/bin/env python3
# 실험 3: 결과 폴더의 단계별 Redis·배치 지표를 Prometheus에서 읽어 redis.csv로 저장
# 사용: python3 monitoring/redis_stats.py loadtest/results/<폴더>
# 단계 구간 평균 (stages.csv가 없으면 실행 전체)
import argparse
import csv
import json
import math
import os
import subprocess
import sys
import unicodedata
import urllib.parse
import urllib.request
from datetime import datetime

# {d}: 구간 길이(초). Redis 작업량 = pubsub_in + pubsub_out + xadd (contracts 7.3), 명령 수는 참고용
QUERIES = [
    ("pubsub_in_per_s", 'sum(increase(editor_messages_total{{type="pubsub_in"}}[{d}s])) / {d}'),
    ("pubsub_out_per_s", 'sum(increase(editor_messages_total{{type="pubsub_out"}}[{d}s])) / {d}'),
    ("xadd_per_s", 'sum(increase(editor_messages_total{{type="xadd"}}[{d}s])) / {d}'),
    ("redis_commands_per_s", "sum(increase(redis_commands_processed_total[{d}s])) / {d}"),
    ("redis_cpu_percent", "100 * sum(increase(redis_cpu_sys_seconds_total[{d}s]) + increase(redis_cpu_user_seconds_total[{d}s])) / {d}"),
    ("redis_net_in_kb_per_s", "sum(increase(redis_net_input_bytes_total[{d}s])) / {d} / 1024"),
    ("redis_net_out_kb_per_s", "sum(increase(redis_net_output_bytes_total[{d}s])) / {d} / 1024"),
    # 평균끼리 나눔 (문서가 0인 순간이 있어도 값이 나옴)
    ("shared_ratio", 'avg_over_time(sum(editor_docs{{mode="shared"}})[{d}s:5s]) / avg_over_time(sum(editor_docs)[{d}s:5s])'),
    ("editor_pods", "max_over_time(count(editor_ws_connections)[{d}s:5s])"),
    ("connections", "avg_over_time(sum(editor_ws_connections)[{d}s:5s])"),
    # 배치·부하 분산: 연결이 가장 많은 파드, 파드마다 센 문서 수, 편집 서버 CPU(코어)
    ("conn_max", "max_over_time(max(editor_ws_connections)[{d}s:5s])"),
    ("pod_docs", "avg_over_time(sum(editor_docs)[{d}s:5s])"),
    ("editor_cpu_cores", 'sum(increase(process_cpu_seconds_total{{job="editor"}}[{d}s])) / {d}'),
    ("editor_cpu_max_pod", 'max(increase(process_cpu_seconds_total{{job="editor"}}[{d}s])) / {d}'),
]
# 계산 값: 문서 하나가 걸친 파드 수, 연결 최대 파드 / 파드 평균
DERIVED = ["pods_per_doc", "conn_imbalance"]
COLUMNS = ["stage", "users", "docs", "started_at", "ended_at", "duration_s", "redis_ops_per_s"] + [name for name, _ in QUERIES] + DERIVED


def query(args, expr, at):
    params = urllib.parse.urlencode({"query": expr, "time": f"{at:.3f}"})
    if args.prometheus:
        with urllib.request.urlopen(f"{args.prometheus}/api/v1/query?{params}", timeout=30) as res:
            body = res.read().decode()
    else:
        path = f"/api/v1/namespaces/default/pods/prometheus-0:9090/proxy/api/v1/query?{params}"
        res = subprocess.run(["kubectl", "--context", args.context, "get", "--raw", path], capture_output=True, text=True)
        if res.returncode != 0:
            sys.exit(f"Prometheus 조회 실패: {res.stderr.strip()}")
        body = res.stdout
    result = json.loads(body)["data"]["result"]
    if not result:
        return None
    value = float(result[0]["value"][1])
    return None if math.isnan(value) or math.isinf(value) else value


def iso_ms(text):
    return datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp() * 1000


def read_windows(run_dir):
    stages_path = os.path.join(run_dir, "stages.csv")
    if os.path.exists(stages_path):
        with open(stages_path, newline="") as f:
            return [
                {
                    "stage": row["stage"],
                    "users": row["users"],
                    "docs": row["docs"],
                    "started_at": row["started_at"],
                    "ended_at": row["ended_at"],
                    "start_ms": float(row["started_at_ms"]),
                    "end_ms": float(row["ended_at_ms"]),
                }
                for row in csv.DictReader(f)
            ]
    with open(os.path.join(run_dir, "settings.json")) as f:
        settings = json.load(f)
    return [
        {
            "stage": "all",
            "users": "",
            "docs": "",
            "started_at": settings["startedAt"],
            "ended_at": settings["finishedAt"],
            "start_ms": iso_ms(settings["startedAt"]),
            "end_ms": iso_ms(settings["finishedAt"]),
        }
    ]


def ratio(a, b):
    return None if a is None or not b else a / b


def fmt(value, digits=3):
    return "" if value is None else f"{value:.{digits}f}"


def width(text):
    # 한글은 터미널에서 두 칸
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def table(header, rows):
    sizes = [max(width(str(cell)) for cell in column) for column in zip(header, *rows)]
    return [
        "  ".join(" " * (size - width(str(cell))) + str(cell) for cell, size in zip(line, sizes))
        for line in [header] + rows
    ]


def collect(args, run_dir):
    rows = []
    shown = []
    for window in read_windows(run_dir):
        d = max(1, round((window["end_ms"] - window["start_ms"]) / 1000))
        values = {name: query(args, expr.format(d=d), window["end_ms"] / 1000) for name, expr in QUERIES}
        parts = [values["pubsub_in_per_s"], values["pubsub_out_per_s"], values["xadd_per_s"]]
        ops = None if None in parts else sum(parts)
        docs = float(window["docs"]) if window["docs"] else None
        values["pods_per_doc"] = ratio(values["pod_docs"], docs)
        values["conn_imbalance"] = ratio(values["conn_max"], ratio(values["connections"], values["editor_pods"]))
        row = {key: window[key] for key in ["stage", "users", "docs", "started_at", "ended_at"]}
        row["duration_s"] = d
        row["redis_ops_per_s"] = fmt(ops)
        row.update({name: fmt(value) for name, value in values.items()})
        rows.append(row)
        shown.append([
            row["users"] or "-",
            fmt(ops, 0) or "-",
            fmt(values["redis_commands_per_s"], 0) or "-",
            fmt(values["redis_cpu_percent"], 1) or "-",
            fmt(values["shared_ratio"], 2) or "-",
            fmt(values["pods_per_doc"], 1) or "-",
            fmt(values["conn_imbalance"], 2) or "-",
            fmt(values["editor_pods"], 0) or "-",
        ])
    with open(os.path.join(run_dir, "redis.csv"), "w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    if args.brief:
        # 단계별 초당 Redis 작업량(성공 기준 5)만 한 줄로 (exp3_run.sh용)
        print("".join(f"{line[1]:>6}" for line in shown))
    else:
        print("\n".join(table(["접속자", "작업량/s", "명령/s", "CPU(%)", "SHARED", "문서당 파드", "연결 최대/평균", "파드"], shown)))


def main():
    parser = argparse.ArgumentParser(description="단계별 Redis·배치 지표를 redis.csv로 저장")
    parser.add_argument("runs", nargs="+", help="loadtest 결과 폴더")
    parser.add_argument("--context", default="kind-erd", help="kubectl context")
    parser.add_argument("--prometheus", help="Prometheus 주소 (없으면 kubectl로 조회)")
    parser.add_argument("--brief", action="store_true", help="단계별 작업량만 한 줄로")
    args = parser.parse_args()
    for run_dir in args.runs:
        if len(args.runs) > 1:
            print(f"\n{run_dir}")
        collect(args, run_dir)


if __name__ == "__main__":
    main()
