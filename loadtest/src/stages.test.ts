// 단계 부하 계산 확인: --stages 읽기, 단계마다 더할 봇, 단계 구간별 지연, 기준을 넘은 첫 단계
// 실행: npm test
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createProbeLog } from './probe'
import type { ProbeLog } from './probe'
import {
  firstStageOverLimit,
  isOverLimit,
  parseStages,
  planStages,
  splitEvenly,
  splitIntoProcesses,
  stageLatency,
  summarizeStage,
} from './stages'
import type { StageLatency } from './stages'

// [보낸 시각, 받은 시각 또는 null(못 받음)] 목록으로 기록을 만듦
function logOf(entries: readonly [number, number | null][]): ProbeLog {
  const log = createProbeLog('update')
  entries.forEach(([sentAt, receivedAt], seq) => {
    log.markSent(seq, sentAt)
    if (receivedAt !== null) {
      log.markReceived(seq, receivedAt)
    }
  })
  return log
}

// 지연 값들로 단계 결과를 만듦
function latencyOf(latencies: readonly number[], sent = latencies.length): StageLatency {
  return summarizeStage(latencies, sent)
}

describe('parseStages', () => {
  it('"접속자 수:유지 초"를 쉼표로 나눠 읽고, 칸 사이 공백은 무시함', () => {
    assert.deepEqual(parseStages('50:60, 100:60 ,200:90.5'), [
      { users: 50, holdSec: 60 },
      { users: 100, holdSec: 60 },
      { users: 200, holdSec: 90.5 },
    ])
  })

  it('한 단계만 있어도 됨', () => {
    assert.deepEqual(parseStages('10:30'), [{ users: 10, holdSec: 30 }])
  })

  it('형식이 틀리거나 값이 0이면 오류', () => {
    for (const raw of ['', '50', '50:', ':60', '50:60,', '50:60,,100:60', 'a:60', '50:-1', '0:60', '50:0', '5.5:60']) {
      assert.throws(() => parseStages(raw), /--stages/, raw)
    }
  })

  it('접속자 수가 늘지 않으면 오류 (봇을 빼지는 않음)', () => {
    assert.throws(() => parseStages('100:60,100:60'), /늘어나야/)
    assert.throws(() => parseStages('100:60,50:60'), /늘어나야/)
  })
})

describe('splitIntoProcesses', () => {
  it('프로세스당 최대 수 이하로 고르게 나누고, 나머지는 앞 프로세스부터 하나씩 더 맡김', () => {
    assert.deepEqual(splitIntoProcesses(70, 30), [24, 23, 23])
    assert.deepEqual(splitIntoProcesses(60, 30), [30, 30])
    assert.deepEqual(splitIntoProcesses(5, 30), [5])
  })

  it('0개면 프로세스를 띄우지 않음', () => {
    assert.deepEqual(splitIntoProcesses(0, 30), [])
  })
})

describe('splitEvenly', () => {
  it('정해진 프로세스 수로 고르게 나눔 (--load-bots · --load-processes)', () => {
    assert.deepEqual(splitEvenly(10, 3), [4, 3, 3])
    assert.deepEqual(splitEvenly(93, 3), [31, 31, 31])
    assert.deepEqual(splitEvenly(0, 2), [])
  })
})

describe('planStages', () => {
  it('문서 하나: 고정 봇을 뺀 나머지를 부하 봇으로 채우고, 단계마다 늘어난 만큼만 새 프로세스로 띄움', () => {
    // 실험 1: --bots 4 --probe → 고정 6명
    const plans = planStages(parseStages('10:180,50:180,100:180,200:180'), {
      kind: 'single-doc',
      fixedUsers: 6,
      loadPerProcess: 30,
    })
    assert.deepEqual(
      plans.map(({ index, users, docs, loadBots, newDocs, newLoadProcesses }) => ({
        index,
        users,
        docs,
        loadBots,
        newDocs,
        newLoadProcesses,
      })),
      [
        { index: 1, users: 10, docs: 1, loadBots: 4, newDocs: 1, newLoadProcesses: [4] },
        { index: 2, users: 50, docs: 1, loadBots: 44, newDocs: 0, newLoadProcesses: [20, 20] },
        { index: 3, users: 100, docs: 1, loadBots: 94, newDocs: 0, newLoadProcesses: [25, 25] },
        { index: 4, users: 200, docs: 1, loadBots: 194, newDocs: 0, newLoadProcesses: [25, 25, 25, 25] },
      ],
    )
    assert.deepEqual(
      plans.map((plan) => plan.holdSec),
      [180, 180, 180, 180],
    )
  })

  it('문서 하나: 첫 단계가 고정 봇 수와 같으면 부하 봇 없이 시작', () => {
    const [first] = planStages(parseStages('6:60,10:60'), { kind: 'single-doc', fixedUsers: 6, loadPerProcess: 30 })
    assert.equal(first.loadBots, 0)
    assert.deepEqual(first.newLoadProcesses, [])
  })

  it('문서 하나: 접속자가 고정 봇보다 적으면 오류', () => {
    assert.throws(
      () => planStages(parseStages('4:60'), { kind: 'single-doc', fixedUsers: 6, loadPerProcess: 30 }),
      /1단계 접속자 4명/,
    )
  })

  it('여러 문서: 문서 하나의 인원으로 나눠 문서 수를 정하고, 단계마다 늘어난 문서만 새로 붙임', () => {
    // 실험 3: --bots 3 --probe → 문서당 5명
    const plans = planStages(parseStages('50:60,100:60,200:60'), { kind: 'multi-doc', usersPerDoc: 5 })
    assert.deepEqual(
      plans.map(({ users, docs, loadBots, newDocs, newLoadProcesses }) => ({
        users,
        docs,
        loadBots,
        newDocs,
        newLoadProcesses,
      })),
      [
        { users: 50, docs: 10, loadBots: 0, newDocs: 10, newLoadProcesses: [] },
        { users: 100, docs: 20, loadBots: 0, newDocs: 10, newLoadProcesses: [] },
        { users: 200, docs: 40, loadBots: 0, newDocs: 20, newLoadProcesses: [] },
      ],
    )
  })

  it('여러 문서: 접속자 수가 문서 하나의 인원으로 나눠떨어지지 않으면 오류', () => {
    assert.throws(() => planStages(parseStages('50:60,102:60'), { kind: 'multi-doc', usersPerDoc: 5 }), /2단계 접속자 102명/)
  })
})

describe('stageLatency', () => {
  const window = { startedAt: 1_000, endedAt: 2_000 }

  it('보낸 시각이 구간 안(시작 포함, 끝 제외)인 측정만 셈', () => {
    const log = logOf([
      [999, 1_010], // 구간 전에 보냄 → 제외
      [1_000, 1_020], // 시작 시각 → 포함, 20ms
      [1_500, 1_530], // 30ms
      [2_000, 2_005], // 끝 시각 → 제외
    ])
    const result = stageLatency([log], window)
    assert.equal(result.sent, 2)
    assert.equal(result.received, 2)
    assert.equal(result.missing, 0)
    assert.equal(result.summary.p50, 25)
    assert.equal(result.summary.max, 30)
  })

  it('구간 안에 보냈으면 다음 구간에 늦게 받아도 이 단계로 셈, 못 받은 것은 미도착', () => {
    const log = logOf([
      [1_900, 2_400], // 다음 단계에 도착, 500ms
      [1_950, null], // 못 받음
    ])
    const result = stageLatency([log], window)
    assert.equal(result.sent, 2)
    assert.equal(result.received, 1)
    assert.equal(result.missing, 1)
    assert.equal(result.summary.max, 500)
    // 2개 중 1개 미도착이면 p95 자리가 미도착에 걸림
    assert.equal(result.p95WithMissing, Number.POSITIVE_INFINITY)
  })

  it('여러 문서의 기록을 합쳐 한 번에 백분위를 구함', () => {
    const result = stageLatency([logOf([[1_100, 1_110]]), logOf([[1_200, 1_250]])], window)
    assert.equal(result.sent, 2)
    assert.equal(result.received, 2)
    assert.equal(result.summary.max, 50)
  })

  it('구간 안에 보낸 것이 없으면 0개, 백분위는 NaN', () => {
    const result = stageLatency([logOf([[500, 510]])], window)
    assert.equal(result.sent, 0)
    assert.equal(result.summary.count, 0)
    assert.ok(Number.isNaN(result.summary.p95))
    assert.ok(Number.isNaN(result.p95WithMissing))
  })
})

describe('summarizeStage', () => {
  it('미도착이 없으면 판정용 p95는 받은 표본의 p95와 같음', () => {
    const stage = summarizeStage([30, 10, 20, 40], 4)
    assert.equal(stage.p95WithMissing, stage.summary.p95)
  })

  it('미도착이 p95 자리에 걸리지 않아도 보낸 개수로 자리를 정하므로 값이 커짐', () => {
    // 1~20ms 20개 + 미도착 1개 = 보냄 21개: 자리 (21-1)×0.95 = 19 → 정렬한 20번째 값 20ms
    // 받은 20개만 보면 자리 (20-1)×0.95 = 18.05 → 19.05ms
    const stage = summarizeStage(Array.from({ length: 20 }, (_, i) => i + 1), 21)
    assert.equal(stage.missing, 1)
    assert.ok(Math.abs(stage.summary.p95 - 19.05) < 1e-9)
    assert.equal(stage.p95WithMissing, 20)
  })
})

describe('isOverLimit', () => {
  // 지연 value인 표본 count개
  const repeat = (count: number, value: number) => Array.from({ length: count }, () => value)

  it('100개 중 1개만 10ms에 받고 99개 미도착: 받은 p95는 10ms지만 기준을 넘은 것으로 봄', () => {
    const stage = latencyOf([10], 100)
    assert.equal(stage.summary.p95, 10)
    assert.equal(stage.p95WithMissing, Number.POSITIVE_INFINITY)
    assert.equal(isOverLimit(stage), true)
  })

  it('100개 중 하나도 받지 못하면 넘은 것', () => {
    assert.equal(isOverLimit(latencyOf([], 100)), true)
  })

  it('100개 중 96개를 50ms에 받으면(미도착 4개) 기준 안', () => {
    const stage = latencyOf(repeat(96, 50), 100)
    assert.equal(stage.p95WithMissing, 50)
    assert.equal(isOverLimit(stage), false)
  })

  it('100개 중 95개를 50ms에 받으면(미도착 5개) 넘은 것: 자리 99×0.95 = 94.05의 뒤 칸이 미도착', () => {
    assert.equal(isOverLimit(latencyOf(repeat(95, 50), 100)), true)
  })

  it('보낸 것이 없으면 판단하지 않음 (넘지 않은 것으로 나옴)', () => {
    assert.equal(isOverLimit(latencyOf([], 0)), false)
  })
})

describe('firstStageOverLimit', () => {
  it('p95가 기준을 넘은 첫 단계 번호(0부터), 기준과 같으면 넘지 않은 것', () => {
    const stages = [latencyOf([10, 20]), latencyOf([200, 200]), latencyOf([150, 250, 300]), latencyOf([500])]
    assert.equal(firstStageOverLimit(stages), 2)
  })

  it('모두 기준 안이면 null', () => {
    assert.equal(firstStageOverLimit([latencyOf([10]), latencyOf([20])]), null)
  })

  it('보냈는데 하나도 받지 못한 단계는 넘은 것으로 봄, 보낸 것도 없으면 판단하지 않음', () => {
    assert.equal(firstStageOverLimit([latencyOf([], 0), latencyOf([10]), latencyOf([], 5)]), 2)
  })

  it('기준 값을 바꿀 수 있음', () => {
    assert.equal(firstStageOverLimit([latencyOf([60]), latencyOf([120])], 100), 1)
  })
})
