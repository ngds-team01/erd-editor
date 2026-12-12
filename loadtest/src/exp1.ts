// 실험 1 실행기: 봇·측정은 index.ts(npm run bot)를 하위 프로세스로 그대로 쓰고, 이 파일은 kubectl 확인·port-forward·결과 정리만 함
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { EXP1_USERS, exp1Report, layoutFor, readLatencies, runsCsv } from './exp1Report'
import type { Exp1Run } from './exp1Report'
import { parseCsv } from './exp2Report'
import {
  addHistograms,
  collectMeta,
  cpuStatDiff,
  histogramDiff,
  kube,
  LOADTEST_DIR,
  metricValue,
  portForward,
  readHistogram,
  runMain,
  sleep,
  startBot,
} from './kube'
import type { CpuStat, Histogram, Kube, PodInfo, PortForward } from './kube'
import { timestampForDir } from './results'

// 제안서 조건: 편집 서버 파드 2개
const EDITOR_PODS = 2
// 편집 서버 파드 2개가 Ready가 되기를 기다리는 최대 시간
const READY_TIMEOUT_MS = 120_000
// 앞 회차의 문서가 모든 파드에서 내려가기를 기다리는 최대 시간 (내려가야 SHARED 확인이 이번 문서만 봄)
const UNLOAD_TIMEOUT_MS = 60_000
// 편집 시작 뒤 SHARED를 확인하기까지 (모든 봇이 붙은 뒤라 바로 SHARED여야 하지만 JOIN 전파 여유를 둠)
const SHARED_CHECK_DELAY_MS = 5_000
// 회차가 끝난 뒤 파드 재시작을 다시 확인하기까지
// 끝나기 직전에 응답을 멈춘 파드는 liveness 실패가 쌓이는 동안(10초마다 6번) 아직 재시작 전일 수 있음.
// readiness(5초마다, 3번 실패)가 그 파드를 NotReady로 바꿀 시간을 기다린 뒤, 다시 Ready가 될 때까지 기다려 비교
const RECHECK_DELAY_MS = 20_000
const SYNC_LATENCY = 'editor_sync_latency_seconds'

function readOptions() {
  const { values } = parseArgs({
    options: {
      // 접속자 수 (README 실험 1 표에 있는 값만)
      users: { type: 'string', default: EXP1_USERS.join(',') },
      // 반복 수 (제안서: 3회 반복)
      reps: { type: 'string', default: '3' },
      // 회차마다 편집 시간(초) (제안서: 단계별 3분)
      duration: { type: 'string', default: '180' },
      rate: { type: 'string', default: '1' },
      // 회차 사이 쉬는 시간(초): 앞 회차의 스냅샷·기록이 끝나 서버가 조용해지도록
      rest: { type: 'string', default: '30' },
      // HAProxy 입구 (정식 봇·부하 봇이 붙음). 클러스터가 다른 PC면 그 PC의 주소
      url: { type: 'string', default: 'ws://localhost:8088/ws' },
      // 보내는 봇·받는 봇이 쓸 이 PC의 port-forward 포트
      'sender-port': { type: 'string', default: '9000' },
      'receiver-port': { type: 'string', default: '9001' },
      context: { type: 'string', default: 'kind-erd' },
      namespace: { type: 'string', default: 'default' },
    },
  })
  const positive = (name: string, raw: string): number => {
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`--${name} 값은 1 이상의 정수여야 합니다: ${raw}`)
    }
    return value
  }
  const users = values.users.split(',').map((part) => positive('users', part.trim()))
  users.forEach(layoutFor) // 표에 없는 값이면 여기서 오류
  const senderPort = positive('sender-port', values['sender-port'])
  const receiverPort = positive('receiver-port', values['receiver-port'])
  if (senderPort === receiverPort) {
    throw new Error('--sender-port와 --receiver-port는 달라야 합니다')
  }
  return {
    users,
    reps: positive('reps', values.reps),
    durationSec: positive('duration', values.duration),
    rate: Number(values.rate),
    restSec: Number(values.rest),
    url: values.url,
    senderPort,
    receiverPort,
    context: values.context,
    namespace: values.namespace,
  }
}

type Options = ReturnType<typeof readOptions>

// 실행 전 확인: 파드 2개가 Ready, HPA 꺼짐 (파드 수가 실행 중에 바뀌면 조건이 달라짐)
async function checkCluster(k: Kube): Promise<void> {
  if (await k.hpaOn()) {
    throw new Error('HPA가 켜져 있습니다. 저장소 최상위에서 make hpa-off로 끈 뒤 다시 실행하세요')
  }
  const replicas = await k.replicas('editor')
  if (replicas !== EDITOR_PODS) {
    throw new Error(
      `편집 서버 레플리카가 ${replicas}개입니다 (실험 1은 ${EDITOR_PODS}개). ` +
        `kubectl --context <context> scale deployment/editor --replicas=${EDITOR_PODS}`,
    )
  }
  await readyEditorPods(k)
}

// Ready인 편집 서버 파드 2개 (이름순). 앞 회차에서 파드가 재시작됐을 수 있으므로 READY_TIMEOUT_MS까지 기다림
async function readyEditorPods(k: Kube): Promise<PodInfo[]> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  for (;;) {
    const pods = await k.pods('editor')
    const live = pods.filter((pod) => pod.ready && !pod.terminating).sort((a, b) => a.name.localeCompare(b.name))
    if (live.length === EDITOR_PODS && pods.length === EDITOR_PODS) {
      return live
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Ready인 편집 서버 파드가 ${live.length}개입니다 (전체 ${pods.length}개, 필요 ${EDITOR_PODS}개). make status로 확인하세요`,
      )
    }
    await sleep(1000)
  }
}

// 모든 파드에서 열린 문서가 0이 될 때까지 (앞 회차 문서가 남아 있으면 SHARED 확인이 그 문서를 볼 수 있음)
async function waitUnloaded(k: Kube, pods: readonly PodInfo[]): Promise<void> {
  const deadline = Date.now() + UNLOAD_TIMEOUT_MS
  for (;;) {
    const open = await Promise.all(pods.map(async (pod) => metricValue(await k.metrics(pod.name), 'editor_docs')))
    if (open.every((count) => count === 0)) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error('열린 문서가 내려가지 않습니다 (브라우저 등 다른 클라이언트가 문서를 열고 있는지 확인)')
    }
    await sleep(1000)
  }
}

// 두 파드의 서버 측 지연 히스토그램 합, 읽지 못하면 null
async function syncLatency(k: Kube, pods: readonly PodInfo[]): Promise<Histogram | null> {
  try {
    return addHistograms(await Promise.all(pods.map(async (pod) => readHistogram(await k.metrics(pod.name), SYNC_LATENCY))))
  } catch {
    return null
  }
}

// 파드마다 cpu.stat과 읽은 시각, 읽지 못하면 null
type CpuReading = { at: number; stats: { pod: string; stat: CpuStat }[] }

async function readCpu(k: Kube, pods: readonly PodInfo[]): Promise<CpuReading | null> {
  try {
    const stats = await Promise.all(pods.map(async (pod) => ({ pod: pod.name, stat: await k.cpuStat(pod.name) })))
    return { at: Date.now(), stats }
  } catch {
    return null
  }
}

// 두 번 읽은 값의 차이 = 이 실행 동안의 CPU 사용·제한
function cpuDuring(before: CpuReading | null, after: CpuReading | null): Exp1Run['cpu'] {
  if (before === null || after === null) {
    return null
  }
  return after.stats.map(({ pod, stat }) => {
    const start = before.stats.find((entry) => entry.pod === pod)
    return { pod, stat: start ? cpuStatDiff(stat, start.stat) : stat, elapsedMs: after.at - before.at }
  })
}

// 두 파드 모두 SHARED 문서가 있는지, 읽지 못하면 null
async function bothShared(k: Kube, pods: readonly PodInfo[]): Promise<boolean | null> {
  try {
    const shared = await Promise.all(
      pods.map(async (pod) => metricValue(await k.metrics(pod.name), 'editor_docs', { mode: 'shared' })),
    )
    return shared.every((count) => count >= 1)
  } catch {
    return null
  }
}

// 실행 전후 파드 비교: 이름이나 재시작 수가 다르면 그동안 파드가 죽었다 살아난 것
function podsChanged(before: readonly PodInfo[], after: readonly PodInfo[]): boolean {
  const key = (pods: readonly PodInfo[]) =>
    pods
      .filter((pod) => !pod.terminating)
      .map((pod) => `${pod.name}:${pod.restarts}`)
      .sort()
      .join(',')
  return key(before) !== key(after)
}

// 회차가 끝나고 RECHECK_DELAY_MS 뒤 두 파드가 다시 Ready가 되면 실행 전과 비교
// READY_TIMEOUT_MS 안에 Ready로 돌아오지 않으면 서버가 버티지 못한 것으로 봄
async function changedAfterSettle(k: Kube, before: readonly PodInfo[]): Promise<boolean> {
  await sleep(RECHECK_DELAY_MS)
  try {
    return podsChanged(before, await readyEditorPods(k))
  } catch {
    return true
  }
}

async function runOnce(options: Options, k: Kube, outDir: string, stamp: string, users: number, rep: number): Promise<Exp1Run> {
  const layout = layoutFor(users)
  const label = `u${users}-r${rep}`
  const docId = `exp1-${stamp}-${label}`
  const pods = await readyEditorPods(k)
  await waitUnloaded(k, pods)

  // 보내는 봇 → 파드 1, 받는 봇 → 파드 2
  const forwards: PortForward[] = []
  try {
    forwards.push(await portForward(options, pods[0].name, options.senderPort))
    forwards.push(await portForward(options, pods[1].name, options.receiverPort))
    const [sender, receiver] = forwards
    console.log(`\n== 접속자 ${users}명 · 회차 ${rep}/${options.reps} · 문서 ${docId} ==`)
    console.log(`  보내는 봇 → ${sender.pod} (${sender.url}) · 받는 봇 → ${receiver.pod} (${receiver.url})`)

    const latencyBefore = await syncLatency(k, pods)
    const cpuBefore = await readCpu(k, pods)
    const args = [
      ...['--url', options.url, '--doc', docId, '--bots', String(layout.bots)],
      ...(layout.loadBots > 0 ? ['--load-bots', String(layout.loadBots), '--load-processes', String(layout.loadProcesses)] : []),
      ...['--rate', String(options.rate), '--duration', String(options.durationSec)],
      ...['--probe', '--sender-url', sender.url, '--receiver-url', receiver.url, '--name', `exp1-${label}`],
    ]
    const child = startBot(args, path.join(outDir, `${label}.log`), label)

    // 편집 중 SHARED 확인 (봇이 붙지 못하고 끝나면 확인하지 않음)
    let shared: boolean | null = null
    try {
      await child.waitFor('편집 시작')
      await sleep(SHARED_CHECK_DELAY_MS)
      shared = await bothShared(k, pods)
      console.log(`  편집 중 두 파드 모두 SHARED: ${shared === null ? '확인 못 함' : shared ? '예' : '아니요'}`)
    } catch {
      shared = null
    }

    const { code, resultDir } = await child.done
    const portForwardLost = forwards.some((forward) => forward.lost())
    // 서버 측 지연·CPU는 실행 직후에 읽음 (기다린 뒤에 읽으면 쉬는 시간까지 섞임)
    // 파드가 바뀌면 카운터가 처음부터 다시 쌓이므로 실행 전후 차이를 낼 수 없음
    const changedAtEnd = podsChanged(pods, await k.pods('editor'))
    const latencyAfter = changedAtEnd ? null : await syncLatency(k, pods)
    const cpuAfter = changedAtEnd ? null : await readCpu(k, pods)
    const changed = changedAtEnd || (await changedAfterSettle(k, pods))
    if (changed && !changedAtEnd) {
      console.log('  끝난 뒤 다시 확인: 편집 서버 파드가 재시작됨')
    }
    const serverLatency = !changed && latencyBefore && latencyAfter ? histogramDiff(latencyAfter, latencyBefore) : null
    const cpu = changed ? null : cpuDuring(cpuBefore, cpuAfter)

    const read = (file: string) => (resultDir ? readFileSync(path.join(resultDir, file), 'utf8') : null)
    let summary: Record<string, string> | null = null
    let latencies = { update: [] as number[], awareness: [] as number[] }
    try {
      summary = parseCsv(read('summary.csv') ?? '')[0] ?? null
      latencies = readLatencies(read('samples.csv') ?? '')
    } catch {
      summary = null
    }
    return {
      users,
      rep,
      resultDir: resultDir ? path.relative(LOADTEST_DIR, resultDir) : null,
      exitCode: code,
      summary,
      latencies,
      shared,
      podsChanged: changed,
      portForwardLost,
      serverLatency,
      cpu,
    }
  } finally {
    forwards.forEach((forward) => forward.stop())
  }
}

async function main(): Promise<void> {
  const options = readOptions()
  const k = kube(options)
  const startedAt = new Date()
  const stamp = timestampForDir(startedAt)
  const outDir = path.join(LOADTEST_DIR, 'results', `exp1-${stamp}`)

  await checkCluster(k)
  mkdirSync(outDir, { recursive: true })
  const total = options.users.length * options.reps
  console.log(
    `실험 1 · 접속자 ${options.users.join('·')}명 × ${options.reps}회 (${total}회차) · 회차마다 ${options.durationSec}초 · ` +
      `결과 ${path.relative(LOADTEST_DIR, outDir)}`,
  )
  const meta = await collectMeta(options, k)
  writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify({ ...meta, startedAt: startedAt.toISOString() }, null, 2) + '\n')

  const header = (endedAt: Date | null) => {
    const git = meta.git as { commit: string | null; dirty: boolean }
    const loadPc = meta.loadPc as { cpu: string | null; cores: number }
    const clusterPc = meta.clusterPc as { cpu: string | null; nodes: { cpu: string | null; memory: string | null }[] | null }
    const node = clusterPc.nodes?.[0]
    return (
      `# 실험 1 접속자 수별 동기화 지연\n\n` +
      `- 실행: ${startedAt.toISOString()} ~ ${endedAt ? endedAt.toISOString() : '(진행 중)'}\n` +
      `- 커밋: ${git.commit ?? '?'}${git.dirty ? ' (커밋 안 한 변경 있음)' : ''}\n` +
      `- 조건: 편집 서버 파드 ${EDITOR_PODS}개, 문서 1개, 회차마다 ${options.durationSec}초, 봇당 초당 ${options.rate}회, ` +
      `보내는 봇·받는 봇은 서로 다른 파드\n` +
      `- 부하 PC: ${loadPc.cpu ?? '?'} (${loadPc.cores}코어)\n` +
      `- 클러스터 PC: ${clusterPc.cpu ?? '?'} (노드당 CPU ${node?.cpu ?? '?'} · 메모리 ${node?.memory ?? '?'})\n\n`
    )
  }

  const runs: Exp1Run[] = []
  // 회차마다 다시 써서, 중간에 멈춰도 그때까지의 결과가 남게 함
  const save = (endedAt: Date | null) => {
    writeFileSync(path.join(outDir, 'runs.csv'), runsCsv(runs, 'shared'))
    writeFileSync(path.join(outDir, 'report.md'), header(endedAt) + exp1Report(runs, 'shared'))
  }

  let count = 0
  for (const users of options.users) {
    for (let rep = 1; rep <= options.reps; rep += 1) {
      count += 1
      const result = await runOnce(options, k, outDir, stamp, users, rep)
      runs.push(result)
      save(null)
      const update = result.summary?.update_p95_ms || '-'
      console.log(
        `  회차 ${count}/${total} 끝 · ${result.summary?.passed === 'true' ? 'PASS' : 'FAIL'} · update p95 ${update}ms` +
          `${result.podsChanged ? ' · 파드 바뀜' : ''}${result.portForwardLost ? ' · port-forward 끊김' : ''}`,
      )
      if (count < total && options.restSec > 0) {
        await sleep(options.restSec * 1000)
      }
    }
  }
  save(new Date())
  console.log(`\n${header(new Date())}${exp1Report(runs, 'shared')}`)
  console.log(`결과 · ${path.relative(LOADTEST_DIR, outDir)}`)
}

runMain(main)
