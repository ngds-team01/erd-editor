// 단계 부하 (#57): 접속자 수를 단계적으로 늘리며 단계마다 지연·편집 수를 따로 잼 (실험 1·3)
// 이 파일은 계산만 함: --stages 읽기, 단계마다 더할 봇 정하기, 지연 표본을 단계 구간으로 나누기, 기준을 넘은 첫 단계 찾기
// 실제로 봇을 띄우고 시간을 재는 일은 index.ts가 함
//
//   --stages "10:180,50:180,100:180"  = 10명으로 180초 → 50명으로 180초 → 100명으로 180초
import type { ProbeLog, ProbeSample } from './probe'
import { percentile, summarize } from './stats'
import type { LatencySummary } from './stats'

// 부하 프로세스 하나에 넣는 부하 봇 수 기본값 (README "봇 수 정하기": 30개 안팎)
export const DEFAULT_LOAD_PER_PROCESS = 30
// 동기화 지연 목표 (제안서 성공 기준 2: p95 ≤ 200ms)
export const P95_LIMIT_MS = 200

// --stages의 한 칸
export type Stage = {
  // 이 단계의 전체 접속자 수 (관찰자 제외)
  users: number
  // 이 단계를 유지하는 시간(초)
  holdSec: number
}

// "10:180, 50:180" → [{ users: 10, holdSec: 180 }, { users: 50, holdSec: 180 }]
// 봇을 더하기만 하고 빼지는 않으므로 접속자 수는 단계마다 늘어나야 함
export function parseStages(raw: string): Stage[] {
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => part === '')) {
    throw new Error(`--stages 형식이 틀립니다: "${raw}" (예: "50:60,100:60,200:60")`)
  }
  const stages = parts.map((part) => {
    const match = /^(\d+)\s*:\s*(\d+(?:\.\d+)?)$/.exec(part)
    if (!match) {
      throw new Error(`--stages의 "${part}"는 "접속자 수:유지 초" 형식이어야 합니다 (예: "50:60")`)
    }
    const users = Number(match[1])
    const holdSec = Number(match[2])
    if (users < 1 || holdSec <= 0) {
      throw new Error(`--stages의 "${part}": 접속자 수는 1 이상, 유지 시간은 0보다 커야 합니다`)
    }
    return { users, holdSec }
  })
  for (let index = 1; index < stages.length; index += 1) {
    if (stages[index].users <= stages[index - 1].users) {
      throw new Error(
        `--stages의 접속자 수는 단계마다 늘어나야 합니다: ${stages[index - 1].users} 다음 ${stages[index].users}`,
      )
    }
  }
  return stages
}

// 단계를 어떻게 채울지
export type StageLayout =
  // 실험 1: 문서 하나. 정식 봇·측정 봇은 처음부터 고정, 나머지 접속자를 부하 봇으로 채움
  | {
      kind: 'single-doc'
      // 처음부터 있는 접속자: --bots + 측정 봇(보내는 봇·받는 봇, --probe일 때 2)
      fixedUsers: number
      // 부하 프로세스 하나에 넣는 최대 부하 봇 수
      loadPerProcess: number
    }
  // 실험 3: 문서 여러 개. 문서 하나에 같은 인원이 붙고, 단계마다 문서를 더함
  | {
      kind: 'multi-doc'
      // 문서 하나의 접속자: --bots + 측정 봇
      usersPerDoc: number
    }

// 단계 하나에서 할 일
export type StagePlan = {
  // 1부터
  index: number
  users: number
  holdSec: number
  // 이 단계까지의 문서 수 / 부하 봇 수 (누적)
  docs: number
  loadBots: number
  // 이 단계에서 새로 붙일 문서 수
  newDocs: number
  // 이 단계에서 새로 띄울 부하 프로세스들의 봇 수 (예: 70개 → [24, 23, 23])
  newLoadProcesses: number[]
}

export function planStages(stages: readonly Stage[], layout: StageLayout): StagePlan[] {
  const plans: StagePlan[] = []
  let docs = 0
  let loadBots = 0
  for (const [position, stage] of stages.entries()) {
    const index = position + 1
    if (layout.kind === 'single-doc') {
      const total = stage.users - layout.fixedUsers
      if (total < 0) {
        throw new Error(
          `--stages ${index}단계 접속자 ${stage.users}명이 처음부터 있는 봇 ${layout.fixedUsers}개(--bots + 측정 봇)보다 적습니다`,
        )
      }
      const added = total - loadBots
      plans.push({
        index,
        users: stage.users,
        holdSec: stage.holdSec,
        docs: 1,
        loadBots: total,
        newDocs: docs === 0 ? 1 : 0,
        newLoadProcesses: splitIntoProcesses(added, layout.loadPerProcess),
      })
      docs = 1
      loadBots = total
    } else {
      if (stage.users % layout.usersPerDoc !== 0) {
        throw new Error(
          `--stages ${index}단계 접속자 ${stage.users}명은 문서 하나의 접속자 ${layout.usersPerDoc}명(--bots + 측정 봇)의 배수여야 합니다`,
        )
      }
      const total = stage.users / layout.usersPerDoc
      plans.push({
        index,
        users: stage.users,
        holdSec: stage.holdSec,
        docs: total,
        loadBots: 0,
        newDocs: total - docs,
        newLoadProcesses: [],
      })
      docs = total
    }
  }
  return plans
}

// 부하 봇 count개를 프로세스당 perProcess개 이하로 고르게 나눔 (예: 70개 · 30개 이하 → 프로세스 3개 [24, 23, 23])
export function splitIntoProcesses(count: number, perProcess: number): number[] {
  if (count <= 0) {
    return []
  }
  return splitEvenly(count, Math.ceil(count / perProcess))
}

// count개를 processes개로 고르게 나눔, 나머지는 앞에서부터 하나씩 더 맡김 (예: 10개 · 3개 → [4, 3, 3])
// 단계 없는 실행의 --load-bots · --load-processes도 이 방식으로 나눔
export function splitEvenly(count: number, processes: number): number[] {
  if (count <= 0) {
    return []
  }
  return Array.from(
    { length: processes },
    (_, slot) => Math.floor(count / processes) + (slot < count % processes ? 1 : 0),
  )
}

// 단계 구간 (epoch ms): 새 봇이 모두 동기화된 시각부터 유지 시간이 끝난 시각까지
export type StageWindow = {
  startedAt: number
  endedAt: number
}

// 단계 하나를 실제로 돌린 결과 (index.ts가 채움)
export type StageRecord = {
  plan: StagePlan
  window: StageWindow
  // 구간 동안의 편집 수 (정식 봇 + 부하 봇, 측정 봇 제외)와 끊김 수
  actions: number
  disconnects: number
  // 경로별 지연, --probe를 껐으면 null
  update: StageLatency | null
  awareness: StageLatency | null
}

// 단계 하나의 지연 (경로 하나)
export type StageLatency = {
  // 이 구간에 보낸 측정용 변경 수와, 그중 받은 수·못 받은 수
  sent: number
  received: number
  missing: number
  // 받은 표본의 백분위, 받은 것이 없으면 count 0에 나머지 NaN
  summary: LatencySummary
  // 판정용 p95: 못 받은 것을 끝내 오지 않은 것(무한히 늦음)으로 치고 보낸 개수 전체로 구함
  // 미도착이 p95 자리에 걸리면 Infinity, 보낸 것이 없으면 NaN
  p95WithMissing: number
}

// 받은 지연 값들과 보낸 개수로 단계 지연을 만듦
export function summarizeStage(latencies: readonly number[], sent: number): StageLatency {
  const sorted = [...latencies].sort((a, b) => a - b)
  return {
    sent,
    received: sorted.length,
    missing: sent - sorted.length,
    summary: summarize(sorted),
    p95WithMissing: percentile(sorted, 0.95, sent),
  }
}

// 보낸 시각이 구간 안(시작 포함, 끝 제외)인 측정만 이 단계로 셈
// 늦게 도착한 표본도 보낸 단계에 들어감: 부하가 큰 단계의 지연이 다음 단계로 넘어가지 않게
// logs: 문서마다의 같은 경로 기록 (여러 문서면 모두 합침)
// latencyOf: 표본에서 지연 값을 꺼내는 방법, results.ts는 samples.csv에 쓴 값(반올림)으로 계산하려고 바꿔 넘김
export function stageLatency(
  logs: readonly ProbeLog[],
  window: StageWindow,
  latencyOf: (sample: ProbeSample) => number = (sample) => sample.latencyMs,
): StageLatency {
  const inWindow = (at: number) => at >= window.startedAt && at < window.endedAt
  const sent = logs.reduce((sum, log) => sum + log.sentTimes().filter(inWindow).length, 0)
  const latencies = logs.flatMap((log) =>
    log
      .samples()
      .filter((sample) => inWindow(sample.sentAt))
      .map(latencyOf),
  )
  return summarizeStage(latencies, sent)
}

// 단계 하나가 지연 기준을 넘었는지, 미도착을 포함한 p95로 판정
// 받은 표본만으로 보면 대부분 못 받은 단계도 도착한 몇 개 덕에 기준 안으로 나올 수 있음
// 보낸 것이 없으면 NaN이라 넘지 않은 것으로 나옴 (판단하지 않음)
export function isOverLimit(stage: StageLatency, limitMs: number = P95_LIMIT_MS): boolean {
  return stage.p95WithMissing > limitMs
}

// 지연 기준을 넘은 첫 단계의 번호(0부터), 모두 기준 안이면 null
export function firstStageOverLimit(stages: readonly StageLatency[], limitMs: number = P95_LIMIT_MS): number | null {
  const index = stages.findIndex((stage) => isOverLimit(stage, limitMs))
  return index === -1 ? null : index
}
