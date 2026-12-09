// kubectl 도우미 중 클러스터 없이 확인할 수 있는 것: 지표 글 읽기, 히스토그램 계산, CPU 모델, port-forward 준비·끊김
// 실행: npm test
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  addHistograms,
  cpuModel,
  cpuStatDiff,
  histogramDiff,
  histogramQuantile,
  metricValue,
  parseCpuStat,
  portForward,
  readHistogram,
  sleep,
} from './kube'
import type { Histogram } from './kube'

// 편집 서버 /metrics 모양 (prom-client 출력)
const METRICS = `# HELP editor_docs 열린 문서 수 (모드별)
# TYPE editor_docs gauge
editor_docs{mode="local"} 0
editor_docs{mode="shared"} 1
# TYPE editor_ws_connections gauge
editor_ws_connections 12
editor_ws_connections_extra 99
# TYPE editor_sync_latency_seconds histogram
editor_sync_latency_seconds_bucket{le="0.001"} 50
editor_sync_latency_seconds_bucket{le="0.01"} 90
editor_sync_latency_seconds_bucket{le="0.1"} 100
editor_sync_latency_seconds_bucket{le="+Inf"} 100
editor_sync_latency_seconds_sum 0.5
editor_sync_latency_seconds_count 100
`

describe('metricValue', () => {
  it('라벨이 맞는 줄만 읽고, 이름이 앞부분만 같은 지표는 섞지 않음', () => {
    assert.equal(metricValue(METRICS, 'editor_docs', { mode: 'shared' }), 1)
    assert.equal(metricValue(METRICS, 'editor_docs'), 1)
    assert.equal(metricValue(METRICS, 'editor_ws_connections'), 12)
  })

  it('없는 지표는 0', () => {
    assert.equal(metricValue(METRICS, 'editor_docs', { mode: 'other' }), 0)
    assert.equal(metricValue('', 'editor_docs'), 0)
  })
})

describe('readHistogram', () => {
  it('누적 버킷·합·개수를 읽고 +Inf를 마지막에 둠', () => {
    const histogram = readHistogram(METRICS, 'editor_sync_latency_seconds')
    assert.deepEqual(histogram.buckets, [
      { le: 0.001, count: 50 },
      { le: 0.01, count: 90 },
      { le: 0.1, count: 100 },
      { le: Number.POSITIVE_INFINITY, count: 100 },
    ])
    assert.equal(histogram.sum, 0.5)
    assert.equal(histogram.count, 100)
  })
})

describe('히스토그램 계산', () => {
  const make = (counts: number[], sum: number): Histogram => ({
    buckets: [0.001, 0.01, 0.1, Number.POSITIVE_INFINITY].map((le, index) => ({ le, count: counts[index] })),
    sum,
    count: counts.at(-1) ?? 0,
  })

  it('파드 두 개를 더하고, 실행 전 값을 빼서 이 실행의 표본만 남김', () => {
    const before = addHistograms([make([10, 10, 10, 10], 0.01), make([0, 0, 0, 0], 0)])
    const after = addHistograms([make([40, 60, 60, 60], 0.2), make([20, 40, 50, 50], 0.3)])
    const run = histogramDiff(after, before)
    assert.deepEqual(
      run.buckets.map((bucket) => bucket.count),
      [50, 90, 100, 100],
    )
    assert.equal(run.count, 100)
    assert.ok(Math.abs(run.sum - 0.49) < 1e-9)
  })

  it('분위수는 그 값이 든 버킷 안에서 선형 보간', () => {
    const histogram = make([50, 90, 100, 100], 0.5)
    // p50: 50번째 = 첫 버킷 끝 → 0.001
    assert.ok(Math.abs(histogramQuantile(histogram, 0.5) - 0.001) < 1e-12)
    // p95: 95번째 = 셋째 버킷(0.01~0.1, 10개) 중 5번째 → 0.01 + 0.09 × 0.5
    assert.ok(Math.abs(histogramQuantile(histogram, 0.95) - 0.055) < 1e-12)
  })

  it('+Inf 버킷에 걸리면 마지막 유한 경계, 표본이 없으면 NaN', () => {
    assert.equal(histogramQuantile(make([0, 0, 50, 100], 0), 0.99), 0.1)
    assert.ok(Number.isNaN(histogramQuantile(make([0, 0, 0, 0], 0), 0.5)))
  })
})

describe('cpuModel', () => {
  it('/proc/cpuinfo의 첫 model name', () => {
    const text = 'processor\t: 0\nmodel name\t: Intel(R) Core(TM) i7-1165G7 @ 2.80GHz\n\nprocessor\t: 1\nmodel name\t: other\n'
    assert.equal(cpuModel(text), 'Intel(R) Core(TM) i7-1165G7 @ 2.80GHz')
    assert.equal(cpuModel('processor : 0\n'), null)
  })
})

describe('parseCpuStat', () => {
  it('cgroup v2: 마이크로초 값을 ms로', () => {
    const text = 'usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\nnr_periods 100\nnr_throttled 7\nthrottled_usec 250000\n'
    assert.deepEqual(parseCpuStat(text), { periods: 100, throttledPeriods: 7, throttledMs: 250, usageMs: 5000 })
  })

  it('cgroup v1: 나노초 값을 ms로, 사용 시간은 없음', () => {
    const text = 'nr_periods 100\nnr_throttled 7\nthrottled_time 250000000\n'
    assert.deepEqual(parseCpuStat(text), { periods: 100, throttledPeriods: 7, throttledMs: 250, usageMs: null })
  })

  it('CPU limit이 없으면 구간 0', () => {
    assert.deepEqual(parseCpuStat('usage_usec 1000\nuser_usec 1000\nsystem_usec 0\n'), {
      periods: 0,
      throttledPeriods: 0,
      throttledMs: 0,
      usageMs: 1,
    })
  })

  it('실행 뒤 − 실행 전', () => {
    const before = { periods: 100, throttledPeriods: 7, throttledMs: 250, usageMs: 5000 }
    const after = { periods: 400, throttledPeriods: 37, throttledMs: 1250, usageMs: 32000 }
    assert.deepEqual(cpuStatDiff(after, before), { periods: 300, throttledPeriods: 30, throttledMs: 1000, usageMs: 27000 })
    assert.equal(cpuStatDiff(after, { ...before, usageMs: null }).usageMs, null)
  })
})

describe('portForward', () => {
  const target = { context: 'test', namespace: 'default' }
  // kubectl 대신 같은 줄을 출력하는 Node 프로그램
  const fake = (script: string) => ({ file: process.execPath, args: ['-e', script] })
  const READY = "console.log('Forwarding from 127.0.0.1:9000 -> 8080');"

  it('"Forwarding from"이 나오면 준비, 직접 멈추면 끊김으로 세지 않음', async () => {
    const forward = await portForward(target, 'editor-a', 9000, 8080, fake(`${READY} setTimeout(() => {}, 60000)`))
    assert.equal(forward.url, 'ws://localhost:9000/ws')
    assert.equal(forward.pod, 'editor-a')
    forward.stop()
    await sleep(300)
    assert.equal(forward.lost(), false)
  })

  it('준비된 뒤 프로세스가 끝나면 끊김', async () => {
    const forward = await portForward(target, 'editor-a', 9000, 8080, fake(`${READY} setTimeout(() => process.exit(1), 100)`))
    assert.equal(forward.lost(), false)
    await sleep(500)
    assert.equal(forward.lost(), true)
  })

  it('준비 전에 끝나면 실패', async () => {
    await assert.rejects(
      portForward(target, 'editor-a', 9000, 8080, fake("console.error('error: pod not found'); process.exit(1)")),
      /준비되기 전에 끝남[\s\S]*pod not found/,
    )
  })
})
