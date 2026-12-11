// 실험 1 결과 정리 (exp1.ts가 씀): 접속자 수별 봇 구성, 하위 실행(index.ts)의 CSV를 읽어 회차 표·접속자 수별 요약·성공 기준 판정
// 계산만 하고 파일·kubectl은 건드리지 않음 (exp1Report.test.ts)
import { parseCsv } from './exp2Report'
import { histogramQuantile } from './kube'
import type { CpuStat, Histogram } from './kube'
import { toCsv } from './results'
import { P95_LIMIT_MS, summarizeStage } from './stages'
import type { StageLatency } from './stages'

// 성공 기준 2 (제안서): 사용자 100명, 서로 다른 파드에서 동기화 지연 p95 ≤ 200ms
export const CRITERION_USERS = 100
// 봇 프로세스의 바쁜 시간이 이보다 크면 비고에 적음 (README "측정값을 믿어도 되는지": 50%보다 한참 낮아야 여유)
export const BUSY_LIMIT = 0.5

export const EXP1_CASES = ['shared', 'local'] as const
export type Exp1Case = (typeof EXP1_CASES)[number]

// 접속자 수 하나를 채우는 봇 구성. 접속자 = bots + loadBots + 2(보내는 봇·받는 봇)
export type Exp1Layout = {
  bots: number
  loadBots: number
  loadProcesses: number
}

// README 실험 1 표. 측정 프로세스는 "봇 수 × 전체 사람 수"만큼 바빠지므로 접속자가 많을수록 --bots를 줄임
// 부하 프로세스는 하나에 30개 안팎 (README "봇 수 정하기")
const LAYOUTS: Record<number, Exp1Layout> = {
  10: { bots: 8, loadBots: 0, loadProcesses: 0 },
  50: { bots: 4, loadBots: 44, loadProcesses: 2 },
  100: { bots: 4, loadBots: 94, loadProcesses: 3 },
  200: { bots: 2, loadBots: 196, loadProcesses: 6 },
}

export const EXP1_USERS = Object.keys(LAYOUTS).map(Number)

export function layoutFor(users: number): Exp1Layout {
  const layout = LAYOUTS[users]
  if (!layout) {
    throw new Error(`접속자 수는 ${EXP1_USERS.join(', ')} 중 하나여야 합니다 (README 실험 1 표): ${users}`)
  }
  return layout
}

// 회차 하나 (exp1.ts가 채움)
export type Exp1Run = {
  users: number
  // 1부터
  rep: number
  // 하위 실행의 결과 폴더, 결과를 저장하기 전에 끝났으면 null
  resultDir: string | null
  exitCode: number
  // summary.csv의 둘째 줄 (열 이름 → 값), 못 읽었으면 null
  summary: Record<string, string> | null
  // samples.csv의 경로별 지연(ms), 받은 것만 들어 있음 (못 받은 수는 summary의 *_missing)
  latencies: { update: number[]; awareness: number[] }
  // 편집 중 두 파드 모두 editor_docs{mode="shared"}였는지. local이거나 확인하지 못했으면 null
  shared: boolean | null
  // 실행 전후로 편집 서버 파드 이름이나 재시작 수가 바뀌었는지
  podsChanged: boolean
  // 실행 중 port-forward가 끊겼는지
  portForwardLost: boolean
  // 서버가 잰 파드 간 지연 (두 파드의 editor_sync_latency_seconds, 실행 뒤 − 실행 전, 단위 초)
  // 측정용 변경만이 아니라 이 실행의 모든 update가 들어 있음. 파드가 바뀌었거나 읽지 못했으면 null
  serverLatency: Histogram | null
  // 편집 서버 파드마다 이 실행 동안의 CPU 사용·제한 (cpu.stat 실행 뒤 − 실행 전)
  // elapsedMs: 두 번 읽은 사이의 시간. 파드가 바뀌었거나 읽지 못했으면 null
  cpu: { pod: string; stat: CpuStat; elapsedMs: number }[] | null
}

// 파드 하나의 CPU 요약: 제한에 걸린 구간 비율, 멈춘 시간(ms), 평균 사용 코어 수
export type PodCpu = { pod: string; throttledRatio: number; throttledMs: number; usageCores: number }

export function podCpu(entry: { pod: string; stat: CpuStat; elapsedMs: number }): PodCpu {
  const { stat, elapsedMs } = entry
  return {
    pod: entry.pod,
    throttledRatio: stat.periods > 0 ? stat.throttledPeriods / stat.periods : Number.NaN,
    throttledMs: stat.throttledMs,
    usageCores: stat.usageMs !== null && elapsedMs > 0 ? stat.usageMs / elapsedMs : Number.NaN,
  }
}

// 가장 오래 멈춘 파드 (부하가 몰린 홈 파드일 것), 기록이 없으면 null
export function mostThrottled(run: Exp1Run): PodCpu | null {
  const pods = (run.cpu ?? []).map(podCpu)
  return pods.reduce<PodCpu | null>((worst, pod) => (worst === null || pod.throttledMs > worst.throttledMs ? pod : worst), null)
}

// 서버 측 지연의 분위수(ms), 없으면 NaN
export function serverQuantileMs(run: Exp1Run, q: number): number {
  return run.serverLatency === null ? Number.NaN : histogramQuantile(run.serverLatency, q) * 1000
}

// samples.csv → 경로별 지연(ms)
export function readLatencies(text: string): { update: number[]; awareness: number[] } {
  const update: number[] = []
  const awareness: number[] = []
  for (const row of parseCsv(text)) {
    const latency = Number(row.latency_ms)
    if (row.path === 'update') {
      update.push(latency)
    } else if (row.path === 'awareness') {
      awareness.push(latency)
    }
  }
  return { update, awareness }
}

// summary.csv의 숫자 칸, 빈칸이면 NaN
function num(summary: Record<string, string> | null, key: string): number {
  const raw = summary?.[key]
  return raw === undefined || raw === '' ? Number.NaN : Number(raw)
}

// 회차를 요약에서 빼야 하는 이유. 비어 있으면 쓸 수 있는 회차
// - 파드가 바뀌었으면 지연에 끊긴 상태가 섞임 (README "서버가 감당하지 못할 때"), 따로 기록만 함
// - shared에서 SHARED가 아니었으면 파드 간 경로를 재지 못한 것
// 이유가 서버 문제인지 측정 문제인지는 runVerdict
export function excludeReasons(run: Exp1Run, experimentCase: Exp1Case): string[] {
  const reasons: string[] = []
  if (run.summary === null) {
    reasons.push(`실행 실패 (종료 코드 ${run.exitCode})`)
    return reasons
  }
  if (run.summary.passed !== 'true') {
    reasons.push('수렴 실패')
  }
  if (experimentCase === 'shared' && run.shared !== true) {
    reasons.push(run.shared === false ? 'SHARED 아님' : 'SHARED 확인 못 함')
  }
  if (run.podsChanged) {
    reasons.push('파드 바뀜')
  }
  if (run.portForwardLost) {
    reasons.push('port-forward 끊김')
  }
  return reasons
}

// 회차 판정
// - used: 요약에 씀
// - measurement: 측정 문제 (port-forward 끊김, SHARED 확인 못 함, 실행 실패). 요약에서 빼고 다시 재면 됨
// - server: 서버 문제 (파드 재시작 · 삭제, 수렴 실패). 서버가 버티지 못한 결과이므로 요약에서 빼되 따로 셈
// 파드가 재시작되면 port-forward도 끊기고 SHARED도 확인하지 못하므로, 서버 문제가 있으면 측정 문제가 함께 있어도 server
export type RunVerdict = 'used' | 'measurement' | 'server'

export function runVerdict(run: Exp1Run, experimentCase: Exp1Case): RunVerdict {
  if (run.podsChanged || (run.summary !== null && run.summary.passed !== 'true')) {
    return 'server'
  }
  return excludeReasons(run, experimentCase).length === 0 ? 'used' : 'measurement'
}

const VERDICT_LABELS: Record<RunVerdict, string> = { used: 'O', measurement: 'X 측정', server: 'X 서버' }

// 요약에서 빼지는 않지만 함께 봐야 할 것: 봇 프로세스가 바빠 측정이 부풀었거나 편집 속도를 다 못 냈을 수 있음
export function warnings(run: Exp1Run): string[] {
  const notes: string[] = []
  if (num(run.summary, 'event_loop_utilization') > BUSY_LIMIT) {
    notes.push('측정 프로세스 바쁨')
  }
  if (num(run.summary, 'load_event_loop_utilization_max') > BUSY_LIMIT) {
    notes.push('부하 프로세스 바쁨')
  }
  return notes
}

// 접속자 수 하나의 요약: 쓸 수 있는 회차의 표본을 모아 한 번에 계산
// 보낸 수는 회차마다의 *_sent를 더함 → 못 받은 것은 무한히 늦은 것으로 쳐서 판정 (단계 부하와 같은 방식)
// serverRuns: 서버 문제 회차 수 (요약 표본에는 넣지 않음)
export type UsersSummary = {
  users: number
  runs: number
  usedRuns: number
  serverRuns: number
  update: StageLatency
  awareness: StageLatency
}

export function summarizeUsers(runs: readonly Exp1Run[], experimentCase: Exp1Case): UsersSummary[] {
  const users = [...new Set(runs.map((run) => run.users))].sort((a, b) => a - b)
  return users.map((count) => {
    const group = runs.filter((run) => run.users === count)
    const used = group.filter((run) => runVerdict(run, experimentCase) === 'used')
    const sum = (key: string) => used.reduce((total, run) => total + num(run.summary, key), 0)
    return {
      users: count,
      runs: group.length,
      usedRuns: used.length,
      serverRuns: group.filter((run) => runVerdict(run, experimentCase) === 'server').length,
      update: summarizeStage(used.flatMap((run) => run.latencies.update), sum('update_sent')),
      awareness: summarizeStage(used.flatMap((run) => run.latencies.awareness), sum('awareness_sent')),
    }
  })
}

// 성공 기준 2 판정 (shared만): 100명 요약의 미도착 포함 update p95
// 100명 회차 중 서버 문제가 하나라도 있으면 나머지 회차의 p95와 관계없이 미충족 (서버가 그 접속자 수를 버티지 못함)
export type CriterionResult =
  | { status: 'met' | 'not-met'; p95: number }
  | { status: 'server-failed'; serverRuns: number; runs: number }
  | { status: 'no-runs' }

export function checkCriterion(summaries: readonly UsersSummary[]): CriterionResult {
  const target = summaries.find((summary) => summary.users === CRITERION_USERS)
  if (target && target.serverRuns > 0) {
    return { status: 'server-failed', serverRuns: target.serverRuns, runs: target.runs }
  }
  if (!target || target.usedRuns === 0 || target.update.sent === 0) {
    return { status: 'no-runs' }
  }
  const p95 = target.update.p95WithMissing
  return { status: p95 <= P95_LIMIT_MS ? 'met' : 'not-met', p95 }
}

// ms 값 표시: 소수점 한 자리, 미도착이 p95 자리에 걸리면 ∞, 값이 없으면 -
function ms(value: number): string {
  if (value === Number.POSITIVE_INFINITY) {
    return '∞'
  }
  return Number.isFinite(value) ? value.toFixed(1) : '-'
}

function percent(value: number): string {
  return Number.isFinite(value) ? `${Math.round(value * 100)}%` : '-'
}

function latencyCells(latency: StageLatency): string {
  const { p50, p95, p99 } = latency.summary
  return `${ms(p50)} / ${ms(p95)} / ${ms(p99)} | ${latency.missing}`
}

// 회차 하나의 지연: summary.csv의 값을 그대로 씀 (요약 계산과 같은 표본)
function runLatencyCells(run: Exp1Run, path: 'update' | 'awareness'): string {
  if (run.summary === null) {
    return '- | -'
  }
  const value = (key: string) => ms(num(run.summary, `${path}_${key}`))
  const missing = run.summary[`${path}_missing`] || '-'
  return `${value('p50_ms')} / ${value('p95_ms')} / ${value('p99_ms')} | ${missing}`
}

// report.md 본문 (머리말은 exp1.ts가 붙임)
export function exp1Report(runs: readonly Exp1Run[], experimentCase: Exp1Case): string {
  const lines = [
    '## 회차별',
    '',
    '| 접속자 | 회차 | 요약에 씀 | update p50 / p95 / p99 (ms) | 미도착 | awareness p50 / p95 / p99 (ms) | 미도착 | 서버 측 파드 간 p50 / p95 (ms) | CPU 제한 (걸린 구간 · 멈춘 시간 · 평균 사용) | 편집 (부하 봇) | 바쁜 시간 (측정 / 부하) | 비고 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ]
  for (const run of runs) {
    const reasons = excludeReasons(run, experimentCase)
    const notes = [...reasons, ...warnings(run)]
    const actions = run.summary === null ? '-' : `${run.summary.actions || '-'} (${run.summary.load_actions || '0'})`
    const busy = `${percent(num(run.summary, 'event_loop_utilization'))} / ${percent(num(run.summary, 'load_event_loop_utilization_max'))}`
    const server = `${ms(serverQuantileMs(run, 0.5))} / ${ms(serverQuantileMs(run, 0.95))}`
    const worst = mostThrottled(run)
    const cpu =
      worst === null
        ? '-'
        : `${percent(worst.throttledRatio)} · ${Math.round(worst.throttledMs)}ms · ` +
          `${Number.isFinite(worst.usageCores) ? worst.usageCores.toFixed(2) : '-'}코어`
    lines.push(
      `| ${run.users} | ${run.rep} | ${VERDICT_LABELS[runVerdict(run, experimentCase)]} | ${runLatencyCells(run, 'update')} | ` +
        `${runLatencyCells(run, 'awareness')} | ${server} | ${cpu} | ${actions} | ${busy} | ${notes.join(', ')} |`,
    )
  }

  const summaries = summarizeUsers(runs, experimentCase)
  lines.push(
    '',
    '## 접속자 수별 (쓸 수 있는 회차의 표본을 모아 계산)',
    '',
    '| 접속자 | 쓴 회차 | 서버 문제 | update p50 / p95 / p99 (ms) | 미도착 | 미도착 포함 update p95 (ms) | awareness p50 / p95 / p99 (ms) | 미도착 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  )
  for (const summary of summaries) {
    lines.push(
      `| ${summary.users} | ${summary.usedRuns}/${summary.runs} | ${summary.serverRuns}/${summary.runs} | ${latencyCells(summary.update)} | ` +
        `${ms(summary.update.p95WithMissing)} | ${latencyCells(summary.awareness)} |`,
    )
  }

  lines.push('')
  if (experimentCase === 'shared') {
    const criterion = checkCriterion(summaries)
    const label = `성공 기준 2 (${CRITERION_USERS}명 update p95 ≤ ${P95_LIMIT_MS}ms, 미도착 포함)`
    lines.push(
      criterion.status === 'server-failed'
        ? `- ${label}: 미충족 (서버 문제 ${criterion.serverRuns}/${criterion.runs}회: 파드 재시작 또는 수렴 실패)`
        : criterion.status === 'no-runs'
          ? `- ${label}: 판정 못 함 (${CRITERION_USERS}명 회차 중 쓸 수 있는 것이 없음)`
          : `- ${label}: ${criterion.status === 'met' ? '충족' : '미충족'} (${ms(criterion.p95)}ms)`,
    )
  } else {
    lines.push('- 파드 1개 기준값 (파드 안 경로). 성공 기준 판정에는 쓰지 않음')
  }
  lines.push(
    '- 서버 측 파드 간 지연은 서버가 다른 파드의 update를 받은 순간까지만 잰 값이라 봇이 잰 update 지연보다 작거나 같아야 함. ' +
      '버킷 경계(1·2.5·5·10·25·50·100·200ms …)로 추정한 값이라 대략적인 비교에만 씀',
    '- CPU 제한은 편집 서버 파드 중 가장 오래 멈춘 파드의 값. 걸린 구간은 CPU limit을 다 써서 100ms 구간이 끝날 때까지 멈춘 구간의 비율이고, ' +
      '멈춘 시간이 길면 측정 지연에 CPU limit 때문에 기다린 시간이 섞인 것',
  )
  const count = (verdict: RunVerdict) => runs.filter((run) => runVerdict(run, experimentCase) === verdict).length
  if (count('measurement') > 0) {
    lines.push(`- 측정 문제로 요약에서 뺀 회차 ${count('measurement')}개 (port-forward 끊김 · SHARED 확인 못 함 · 실행 실패). 다시 재면 됨`)
  }
  if (count('server') > 0) {
    lines.push(
      `- 서버 문제 회차 ${count('server')}개 (파드 재시작 · 수렴 실패). 서버가 그 접속자 수를 버티지 못한 결과로, ` +
        '요약 표본에서는 빼고 접속자 수별 표의 "서버 문제"에 셈. 지연은 회차별 표에만 남김',
    )
  }
  return lines.join('\n') + '\n'
}

// runs.csv: 회차마다 summary.csv 한 줄 앞에 접속자 수·회차·판정을 붙임
// summary.csv는 실행마다 열 순서가 같으므로(README) 처음 읽은 회차의 열 이름을 씀
export function runsCsv(runs: readonly Exp1Run[], experimentCase: Exp1Case): string {
  const summaryKeys = Object.keys(runs.find((run) => run.summary !== null)?.summary ?? {})
  const header = [
    ...['case', 'users', 'rep', 'used', 'verdict', 'notes', 'shared', 'pods_changed', 'port_forward_lost', 'exit_code', 'result_dir'],
    ...['server_sync_count', 'server_sync_p50_ms', 'server_sync_p95_ms'],
    ...['cpu_throttled_ratio_max', 'cpu_throttled_ms_max', 'cpu_usage_cores_max'],
    ...summaryKeys,
  ]
  const round = (value: number) => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null)
  return toCsv(
    header,
    runs.map((run) => {
      const reasons = excludeReasons(run, experimentCase)
      const verdict = runVerdict(run, experimentCase)
      // 값마다 두 파드 중 큰 값, 값이 없으면 NaN (빈칸)
      const pods = (run.cpu ?? []).map(podCpu)
      const cpuMax = (pick: (pod: PodCpu) => number) => {
        const values = pods.map(pick).filter(Number.isFinite)
        return values.length === 0 ? Number.NaN : Math.max(...values)
      }
      return [
        experimentCase,
        run.users,
        run.rep,
        verdict === 'used',
        verdict,
        [...reasons, ...warnings(run)].join('; '),
        run.shared,
        run.podsChanged,
        run.portForwardLost,
        run.exitCode,
        run.resultDir,
        run.serverLatency?.count ?? null,
        round(serverQuantileMs(run, 0.5)),
        round(serverQuantileMs(run, 0.95)),
        round(cpuMax((pod) => pod.throttledRatio)),
        round(cpuMax((pod) => pod.throttledMs)),
        round(cpuMax((pod) => pod.usageCores)),
        ...summaryKeys.map((key) => run.summary?.[key] ?? null),
      ]
    }),
  )
}
