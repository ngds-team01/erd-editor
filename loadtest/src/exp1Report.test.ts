// 실험 1 결과 정리 확인: 접속자 수별 봇 구성, samples.csv 읽기, 회차 제외, 접속자 수별 요약, 성공 기준, 결과 표
// 실행: npm test
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  checkCriterion,
  EXP1_USERS,
  excludeReasons,
  exp1Report,
  layoutFor,
  mostThrottled,
  podCpu,
  readLatencies,
  runsCsv,
  runVerdict,
  summarizeUsers,
  warnings,
} from './exp1Report'
import type { Exp1Run } from './exp1Report'
import { parseCsv } from './exp2Report'
import { toCsv } from './results'

// 문제없는 회차 하나, 필요한 칸만 바꿔 씀
function run(overrides: Partial<Exp1Run> = {}, summary: Record<string, string> = {}): Exp1Run {
  return {
    users: 100,
    rep: 1,
    resultDir: 'results/x',
    exitCode: 0,
    summary: {
      name: 'exp1',
      passed: 'true',
      actions: '700',
      load_actions: '14000',
      event_loop_utilization: '0.2',
      load_event_loop_utilization_max: '0.2',
      update_sent: '3',
      update_missing: '0',
      update_p50_ms: '10',
      update_p95_ms: '29',
      update_p99_ms: '29.8',
      awareness_sent: '3',
      awareness_missing: '0',
      awareness_p50_ms: '12',
      awareness_p95_ms: '30',
      awareness_p99_ms: '30',
      ...summary,
    },
    latencies: { update: [10, 20, 30], awareness: [12, 20, 30] },
    shared: true,
    podsChanged: false,
    portForwardLost: false,
    serverLatency: null,
    cpu: null,
    ...overrides,
  }
}

describe('layoutFor', () => {
  it('README 표대로 접속자 = 봇 + 부하 봇 + 측정 봇 2', () => {
    assert.deepEqual(EXP1_USERS, [10, 50, 100, 200])
    for (const users of EXP1_USERS) {
      const layout = layoutFor(users)
      assert.equal(layout.bots + layout.loadBots + 2, users)
    }
    assert.deepEqual(layoutFor(100), { bots: 4, loadBots: 94, loadProcesses: 3 })
    assert.equal(layoutFor(10).loadProcesses, 0)
  })

  it('표에 없는 접속자 수는 오류', () => {
    assert.throws(() => layoutFor(30), /10, 50, 100, 200/)
  })
})

describe('readLatencies', () => {
  it('samples.csv를 경로별로 나눠 읽음', () => {
    const text = toCsv(
      ['path', 'seq', 'sent_at_ms', 'received_at_ms', 'latency_ms', 'doc'],
      [
        ['update', 1, 1000, 1005.5, 5.5, 'd'],
        ['awareness', 1, 1000, 1007, 7, 'd'],
        ['update', 2, 1200, 1210, 10, 'd'],
      ],
    )
    assert.deepEqual(readLatencies(text), { update: [5.5, 10], awareness: [7] })
  })
})

describe('excludeReasons', () => {
  it('문제없는 회차는 비어 있음', () => {
    assert.deepEqual(excludeReasons(run(), 'shared'), [])
  })

  it('실행 실패면 그 이유만', () => {
    assert.deepEqual(excludeReasons(run({ summary: null, exitCode: 1 }), 'shared'), ['실행 실패 (종료 코드 1)'])
  })

  it('수렴 실패, SHARED 아님, 파드 바뀜, port-forward 끊김을 모두 적음', () => {
    const reasons = excludeReasons(run({ shared: false, podsChanged: true, portForwardLost: true }, { passed: 'false' }), 'shared')
    assert.deepEqual(reasons, ['수렴 실패', 'SHARED 아님', '파드 바뀜', 'port-forward 끊김'])
  })

  it('shared에서 SHARED를 확인하지 못하면 빼고, local에서는 보지 않음', () => {
    assert.deepEqual(excludeReasons(run({ shared: null }), 'shared'), ['SHARED 확인 못 함'])
    assert.deepEqual(excludeReasons(run({ shared: null }), 'local'), [])
  })
})

describe('runVerdict', () => {
  it('문제없으면 used', () => {
    assert.equal(runVerdict(run(), 'shared'), 'used')
  })

  it('port-forward 끊김 · SHARED 확인 못 함 · 실행 실패만 있으면 측정 문제', () => {
    assert.equal(runVerdict(run({ portForwardLost: true }), 'shared'), 'measurement')
    assert.equal(runVerdict(run({ shared: null }), 'shared'), 'measurement')
    assert.equal(runVerdict(run({ summary: null, exitCode: 1 }), 'shared'), 'measurement')
  })

  it('파드 재시작이나 수렴 실패는 서버 문제', () => {
    assert.equal(runVerdict(run({ podsChanged: true }), 'shared'), 'server')
    assert.equal(runVerdict(run({}, { passed: 'false' }), 'shared'), 'server')
  })

  it('서버 문제와 측정 문제가 함께 있으면 서버 문제 (재시작하면 port-forward도 끊기고 SHARED도 확인 못 함)', () => {
    const restarted = run({ podsChanged: true, portForwardLost: true, shared: null }, { passed: 'false' })
    assert.equal(runVerdict(restarted, 'shared'), 'server')
  })
})

describe('warnings', () => {
  it('바쁜 시간이 50%를 넘은 프로세스를 적음', () => {
    assert.deepEqual(warnings(run()), [])
    assert.deepEqual(warnings(run({}, { event_loop_utilization: '0.62', load_event_loop_utilization_max: '0.55' })), [
      '측정 프로세스 바쁨',
      '부하 프로세스 바쁨',
    ])
  })
})

describe('summarizeUsers', () => {
  it('쓸 수 있는 회차의 표본만 모으고, 보낸 수를 더해 미도착을 셈', () => {
    const runs = [
      run({ rep: 1, latencies: { update: [10, 20], awareness: [10, 20] } }, { update_sent: '3', awareness_sent: '2' }),
      run({ rep: 2, latencies: { update: [30, 40], awareness: [30, 40] } }, { update_sent: '2', awareness_sent: '2' }),
      // 파드가 바뀐 회차는 빠짐
      run({ rep: 3, podsChanged: true, latencies: { update: [9999], awareness: [9999] } }, { update_sent: '1' }),
      run({ users: 10, latencies: { update: [5], awareness: [5] } }, { update_sent: '1', awareness_sent: '1' }),
    ]
    const [ten, hundred] = summarizeUsers(runs, 'shared')
    assert.equal(ten.users, 10)
    assert.equal(hundred.users, 100)
    assert.equal(hundred.runs, 3)
    assert.equal(hundred.usedRuns, 2)
    assert.equal(hundred.serverRuns, 1)
    assert.equal(hundred.update.sent, 5)
    assert.equal(hundred.update.received, 4)
    assert.equal(hundred.update.missing, 1)
    assert.equal(hundred.update.summary.max, 40)
    assert.equal(hundred.awareness.missing, 0)
  })
})

describe('checkCriterion', () => {
  it('100명 미도착 포함 p95가 200ms 이하면 충족', () => {
    const summaries = summarizeUsers([run({ latencies: { update: [10, 20, 30], awareness: [] } })], 'shared')
    const result = checkCriterion(summaries)
    assert.equal(result.status, 'met')
  })

  it('받은 표본은 빨라도 미도착이 p95 자리에 걸리면 미충족', () => {
    // 20개 보내 18개 받음: p95 자리(19 × 0.95 = 18.05)가 미도착에 걸려 ∞
    const latencies = Array.from({ length: 18 }, () => 10)
    const summaries = summarizeUsers([run({ latencies: { update: latencies, awareness: [] } }, { update_sent: '20' })], 'shared')
    const result = checkCriterion(summaries)
    assert.deepEqual(result, { status: 'not-met', p95: Number.POSITIVE_INFINITY })
  })

  it('200ms를 넘으면 미충족', () => {
    const summaries = summarizeUsers([run({ latencies: { update: [100, 250, 300], awareness: [] } })], 'shared')
    assert.equal(checkCriterion(summaries).status, 'not-met')
  })

  it('100명 회차가 없거나 측정 문제로 모두 빠졌으면 판정하지 않음', () => {
    assert.equal(checkCriterion(summarizeUsers([run({ users: 50 })], 'shared')).status, 'no-runs')
    assert.equal(checkCriterion(summarizeUsers([run({ shared: false })], 'shared')).status, 'no-runs')
  })

  it('100명에 서버 문제 회차가 하나라도 있으면 나머지가 빨라도 미충족', () => {
    const summaries = summarizeUsers([run({ rep: 1 }), run({ rep: 2 }), run({ rep: 3, podsChanged: true })], 'shared')
    assert.deepEqual(checkCriterion(summaries), { status: 'server-failed', serverRuns: 1, runs: 3 })
  })
})

describe('exp1Report', () => {
  it('회차 표에 뺀 이유와 경고를 적고, shared면 성공 기준을 판정', () => {
    const text = exp1Report(
      [run({ rep: 1 }), run({ rep: 2, portForwardLost: true }, { event_loop_utilization: '0.7' })],
      'shared',
    )
    assert.match(text, /\| 100 \| 1 \| O \| 10\.0 \/ 29\.0 \/ 29\.8 \| 0 \|/)
    assert.match(text, /\| 100 \| 2 \| X 측정 \|.*\| port-forward 끊김, 측정 프로세스 바쁨 \|/)
    assert.match(text, /\| 100 \| 1\/2 \| 0\/2 \|/)
    assert.match(text, /성공 기준 2 \(100명 update p95 ≤ 200ms, 미도착 포함\): 충족/)
    assert.match(text, /측정 문제로 요약에서 뺀 회차 1개/)
    assert.doesNotMatch(text, /서버 문제 회차/)
  })

  it('서버 문제 회차는 X 서버로 적고, 접속자 수별 표에 따로 셈', () => {
    const restarted = { podsChanged: true, portForwardLost: true, shared: null }
    const text = exp1Report(
      [run({ rep: 1 }), run({ rep: 2, ...restarted }, { passed: 'false' }), ...[1, 2, 3].map((rep) => run({ users: 200, rep, ...restarted }))],
      'shared',
    )
    assert.match(text, /\| 100 \| 2 \| X 서버 \|.*\| 수렴 실패, SHARED 확인 못 함, 파드 바뀜, port-forward 끊김 \|/)
    assert.match(text, /\| 100 \| 1\/2 \| 1\/2 \|/)
    assert.match(text, /\| 200 \| 0\/3 \| 3\/3 \| - \/ - \/ - \|/)
    assert.match(text, /성공 기준 2 \(100명 update p95 ≤ 200ms, 미도착 포함\): 미충족 \(서버 문제 1\/2회: 파드 재시작 또는 수렴 실패\)/)
    assert.match(text, /서버 문제 회차 4개/)
  })

  it('local은 성공 기준을 판정하지 않음', () => {
    const text = exp1Report([run({ users: 10, shared: null })], 'local')
    assert.match(text, /파드 1개 기준값/)
    assert.doesNotMatch(text, /성공 기준 2/)
  })

  it('실행이 실패한 회차도 표에 남김', () => {
    const text = exp1Report([run({ summary: null, exitCode: 1 })], 'shared')
    assert.match(text, /\| 100 \| 1 \| X 측정 \| - \| - \| - \| - \| - \/ - \| - \| - \| - \/ - \| 실행 실패 \(종료 코드 1\) \|/)
    assert.match(text, /판정 못 함/)
  })
})

describe('서버 측 지연', () => {
  // 1ms 이하 50개, 10ms 이하 90개, 100ms 이하 100개 (단위 초)
  const serverLatency = {
    buckets: [
      { le: 0.001, count: 50 },
      { le: 0.01, count: 90 },
      { le: 0.1, count: 100 },
      { le: Number.POSITIVE_INFINITY, count: 100 },
    ],
    sum: 0.5,
    count: 100,
  }

  it('회차 표에 히스토그램으로 추정한 p50·p95를 ms로 적음', () => {
    const text = exp1Report([run({ serverLatency })], 'shared')
    assert.match(text, /\| 1\.0 \/ 55\.0 \| - \| 700 \(14000\) \|/)
  })

  it('runs.csv에 표본 수와 p50·p95를 적고, 없으면 빈칸', () => {
    const [withServer, without] = parseCsv(runsCsv([run({ serverLatency }), run({ rep: 2 })], 'shared'))
    assert.equal(withServer.server_sync_count, '100')
    assert.equal(withServer.server_sync_p50_ms, '1')
    assert.equal(withServer.server_sync_p95_ms, '55')
    assert.equal(without.server_sync_count, '')
  })
})

describe('CPU 제한', () => {
  // 180초 동안: 파드 a는 1800구간 중 90구간 멈춤(5%) · 1200ms · 평균 0.9코어, 파드 b는 거의 안 씀
  const cpu = [
    { pod: 'editor-a', stat: { periods: 1800, throttledPeriods: 90, throttledMs: 1200, usageMs: 162_000 }, elapsedMs: 180_000 },
    { pod: 'editor-b', stat: { periods: 1800, throttledPeriods: 0, throttledMs: 0, usageMs: 18_000 }, elapsedMs: 180_000 },
  ]

  it('가장 오래 멈춘 파드를 고름', () => {
    assert.deepEqual(mostThrottled(run({ cpu })), { pod: 'editor-a', throttledRatio: 0.05, throttledMs: 1200, usageCores: 0.9 })
    assert.equal(mostThrottled(run()), null)
  })

  it('CPU limit이 없거나 사용 시간이 없으면 그 값은 NaN', () => {
    const entry = { pod: 'editor-a', stat: { periods: 0, throttledPeriods: 0, throttledMs: 0, usageMs: null }, elapsedMs: 1000 }
    const result = podCpu(entry)
    assert.ok(Number.isNaN(result.throttledRatio))
    assert.ok(Number.isNaN(result.usageCores))
  })

  it('회차 표와 runs.csv에 적음', () => {
    assert.match(exp1Report([run({ cpu })], 'shared'), /\| 5% · 1200ms · 0\.90코어 \|/)
    const [withCpu, without] = parseCsv(runsCsv([run({ cpu }), run({ rep: 2 })], 'shared'))
    assert.equal(withCpu.cpu_throttled_ratio_max, '0.05')
    assert.equal(withCpu.cpu_throttled_ms_max, '1200')
    assert.equal(withCpu.cpu_usage_cores_max, '0.9')
    assert.equal(without.cpu_throttled_ms_max, '')
  })
})

describe('runsCsv', () => {
  it('회차 정보 뒤에 summary.csv 열을 그대로 붙임', () => {
    const rows = parseCsv(
      runsCsv([run({ rep: 1 }), run({ rep: 2, summary: null, exitCode: 1, resultDir: null }), run({ rep: 3, podsChanged: true })], 'shared'),
    )
    assert.equal(rows.length, 3)
    assert.equal(rows[0].case, 'shared')
    assert.equal(rows[0].used, 'true')
    assert.equal(rows[0].verdict, 'used')
    assert.equal(rows[0].update_p95_ms, '29')
    assert.equal(rows[1].used, 'false')
    assert.equal(rows[1].verdict, 'measurement')
    assert.equal(rows[2].verdict, 'server')
    assert.equal(rows[1].notes, '실행 실패 (종료 코드 1)')
    assert.equal(rows[1].update_p95_ms, '')
    assert.equal(rows[1].result_dir, '')
  })
})
