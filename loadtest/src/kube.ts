// 실험 1 실행기(exp1.ts)가 쓰는 kubectl 도우미: 파드 정보, 서버 지표 읽기, port-forward, 하위 실행(index.ts), 실행 정보
// exp2.ts에도 비슷한 코드가 있지만, 끝난 실험 2의 동작을 바꾸지 않으려고 그대로 두고 여기에 따로 둠
// 지표 글 읽기(metricValue, readHistogram …)는 kubectl 없이 계산만 하므로 kube.test.ts에서 확인함
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
export const LOADTEST_DIR = path.resolve(import.meta.dirname, '..')
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// port-forward가 준비되기를 기다리는 최대 시간
const PORT_FORWARD_TIMEOUT_MS = 15_000

// ---- kubectl ----

export type KubeTarget = { context: string; namespace: string }

export type PodInfo = {
  name: string
  ready: boolean
  terminating: boolean
  // 첫 컨테이너의 재시작 수 (liveness 실패 등), 실행 전후로 비교함
  restarts: number
  image: string
  imageId: string
  // 첫 컨테이너의 resources (requests·limits), 정하지 않았으면 빈 객체
  resources: { requests?: Record<string, string>; limits?: Record<string, string> }
}

export function kube(target: KubeTarget) {
  const base = ['--context', target.context, '-n', target.namespace]
  const run = async (args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('kubectl', [...base, ...args], { maxBuffer: 64 * 1024 * 1024 })
    return stdout
  }

  const pods = async (app: string): Promise<PodInfo[]> => {
    const list = JSON.parse(await run(['get', 'pods', '-l', `app=${app}`, '-o', 'json']))
    return list.items.map((pod: any) => ({
      name: pod.metadata.name,
      terminating: Boolean(pod.metadata.deletionTimestamp),
      ready: (pod.status.conditions ?? []).some((c: any) => c.type === 'Ready' && c.status === 'True'),
      restarts: pod.status.containerStatuses?.[0]?.restartCount ?? 0,
      image: pod.spec.containers[0]?.image ?? '',
      imageId: pod.status.containerStatuses?.[0]?.imageID ?? '',
      resources: pod.spec.containers[0]?.resources ?? {},
    }))
  }

  const replicas = async (deployment: string): Promise<number> =>
    Number(JSON.parse(await run(['get', 'deployment', deployment, '-o', 'json'])).spec.replicas)

  // HPA(KEDA ScaledObject)가 켜져 있는지. `make hpa-off`는 ScaledObject를 지움
  // KEDA를 설치하지 않은 클러스터는 ScaledObject라는 종류 자체가 없으므로 꺼진 것으로 봄
  const hpaOn = async (name = 'editor'): Promise<boolean> => {
    try {
      return (await run(['get', 'scaledobject', name, '--ignore-not-found', '-o', 'name'])).trim() !== ''
    } catch (error) {
      if (String((error as { stderr?: string }).stderr ?? error).includes("doesn't have a resource type")) {
        return false
      }
      throw error
    }
  }

  // 편집 서버 파드의 /metrics 글 (파드 안에서 wget, README의 확인 방법과 같음)
  const metrics = async (pod: string): Promise<string> => run(['exec', pod, '--', 'wget', '-qO-', 'localhost:8080/metrics'])

  // 컨테이너의 CPU 사용·제한 기록 (cgroup v2는 /sys/fs/cgroup/cpu.stat, v1은 /sys/fs/cgroup/cpu/cpu.stat)
  const cpuStat = async (pod: string): Promise<CpuStat> =>
    parseCpuStat(
      await run(['exec', pod, '--', 'sh', '-c', 'cat /sys/fs/cgroup/cpu.stat 2>/dev/null || cat /sys/fs/cgroup/cpu/cpu.stat']),
    )

  return { run, pods, replicas, hpaOn, metrics, cpuStat }
}

export type Kube = ReturnType<typeof kube>

// ---- 지표 글 읽기 (Prometheus 글 형식) ----

// 한 줄을 이름·라벨·값으로 나눔, 예: editor_docs{mode="shared"} 1 → { name, labels: { mode: 'shared' }, value: 1 }
function parseLine(line: string): { name: string; labels: Record<string, string>; value: number } | null {
  const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+(\S+)/.exec(line)
  if (!match) {
    return null
  }
  const labels: Record<string, string> = {}
  for (const pair of (match[2] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
    labels[pair[1]] = pair[2]
  }
  return { name: match[1], labels, value: Number(match[3]) }
}

// 이름이 정확히 같고 라벨이 모두 맞는 줄의 값을 더함, 예: metricValue(text, 'editor_docs', { mode: 'shared' })
// 맞는 줄이 없으면 0 (서버가 아직 그 지표를 내지 않은 경우)
export function metricValue(text: string, name: string, labels: Record<string, string> = {}): number {
  let total = 0
  for (const line of text.split('\n')) {
    const parsed = line.startsWith('#') ? null : parseLine(line)
    if (parsed && parsed.name === name && Object.entries(labels).every(([key, value]) => parsed.labels[key] === value)) {
      total += parsed.value
    }
  }
  return total
}

// 히스토그램 하나: 누적 버킷(le 이하인 표본 수), 합, 개수
export type Histogram = {
  buckets: { le: number; count: number }[]
  sum: number
  count: number
}

// 예: readHistogram(text, 'editor_sync_latency_seconds') → _bucket{le="…"}, _sum, _count 줄을 읽음
export function readHistogram(text: string, name: string): Histogram {
  const buckets = new Map<number, number>()
  for (const line of text.split('\n')) {
    const parsed = line.startsWith('#') ? null : parseLine(line)
    if (parsed?.name === `${name}_bucket` && parsed.labels.le !== undefined) {
      const le = parsed.labels.le === '+Inf' ? Number.POSITIVE_INFINITY : Number(parsed.labels.le)
      buckets.set(le, (buckets.get(le) ?? 0) + parsed.value)
    }
  }
  return {
    buckets: [...buckets].map(([le, count]) => ({ le, count })).sort((a, b) => a.le - b.le),
    sum: metricValue(text, `${name}_sum`),
    count: metricValue(text, `${name}_count`),
  }
}

// 여러 파드의 히스토그램을 더함 (버킷 경계는 같은 서버 코드라 같음)
export function addHistograms(histograms: readonly Histogram[]): Histogram {
  const buckets = new Map<number, number>()
  for (const histogram of histograms) {
    for (const bucket of histogram.buckets) {
      buckets.set(bucket.le, (buckets.get(bucket.le) ?? 0) + bucket.count)
    }
  }
  return {
    buckets: [...buckets].map(([le, count]) => ({ le, count })).sort((a, b) => a.le - b.le),
    sum: histograms.reduce((total, histogram) => total + histogram.sum, 0),
    count: histograms.reduce((total, histogram) => total + histogram.count, 0),
  }
}

// 실행 뒤 값 − 실행 전 값 = 이 실행 동안 쌓인 표본 (카운터라 계속 늘어나기만 함)
export function histogramDiff(after: Histogram, before: Histogram): Histogram {
  const beforeCount = new Map(before.buckets.map((bucket) => [bucket.le, bucket.count]))
  return {
    buckets: after.buckets.map((bucket) => ({ le: bucket.le, count: bucket.count - (beforeCount.get(bucket.le) ?? 0) })),
    sum: after.sum - before.sum,
    count: after.count - before.count,
  }
}

// 분위수 추정: Prometheus histogram_quantile과 같은 방식 (그 값이 든 버킷 안에서 선형 보간)
// 히스토그램은 버킷 경계만 알므로 봇이 잰 값처럼 정확하지는 않음. 값이 마지막 유한 버킷을 넘으면 그 경계를 돌려줌
// 표본이 없으면 NaN
export function histogramQuantile(histogram: Histogram, q: number): number {
  const total = histogram.buckets.at(-1)?.count ?? 0
  if (total <= 0) {
    return Number.NaN
  }
  const rank = q * total
  let lowerLe = 0
  let lowerCount = 0
  for (const bucket of histogram.buckets) {
    if (bucket.count >= rank) {
      if (bucket.le === Number.POSITIVE_INFINITY) {
        return lowerLe
      }
      const inBucket = bucket.count - lowerCount
      return inBucket === 0 ? bucket.le : lowerLe + ((bucket.le - lowerLe) * (rank - lowerCount)) / inBucket
    }
    lowerLe = bucket.le
    lowerCount = bucket.count
  }
  return lowerLe
}

// ---- CPU 제한 (cgroup cpu.stat) ----

// 컨테이너가 켜진 뒤로 쌓인 값. CPU limit은 100ms 구간(period)마다 쓸 수 있는 시간을 정하고,
// 그 구간에 몫을 다 쓰면 구간이 끝날 때까지 멈춤(throttled)
export type CpuStat = {
  // limit이 적용된 구간 수, limit이 없으면 0
  periods: number
  // 그중 몫을 다 써서 멈춘 구간 수
  throttledPeriods: number
  // 멈춰 있던 시간 합(ms)
  throttledMs: number
  // CPU를 쓴 시간 합(ms), v1에는 이 파일에 없어서 null
  usageMs: number | null
}

// v2: usage_usec, nr_periods, nr_throttled, throttled_usec (마이크로초)
// v1: nr_periods, nr_throttled, throttled_time (나노초)
export function parseCpuStat(text: string): CpuStat {
  const values = new Map<string, number>()
  for (const line of text.split('\n')) {
    const [key, value] = line.trim().split(/\s+/)
    if (key && value !== undefined) {
      values.set(key, Number(value))
    }
  }
  const throttledUsec = values.get('throttled_usec')
  const throttledNs = values.get('throttled_time')
  const usageUsec = values.get('usage_usec')
  return {
    periods: values.get('nr_periods') ?? 0,
    throttledPeriods: values.get('nr_throttled') ?? 0,
    throttledMs: throttledUsec !== undefined ? throttledUsec / 1000 : throttledNs !== undefined ? throttledNs / 1e6 : 0,
    usageMs: usageUsec !== undefined ? usageUsec / 1000 : null,
  }
}

// 실행 뒤 값 − 실행 전 값 = 이 실행 동안의 사용·제한
export function cpuStatDiff(after: CpuStat, before: CpuStat): CpuStat {
  return {
    periods: after.periods - before.periods,
    throttledPeriods: after.throttledPeriods - before.throttledPeriods,
    throttledMs: after.throttledMs - before.throttledMs,
    usageMs: after.usageMs !== null && before.usageMs !== null ? after.usageMs - before.usageMs : null,
  }
}

// ---- 하위 프로세스 (Ctrl+C 때 함께 끝냄) ----

// 실행 중인 하위 프로세스(봇 실행, port-forward)와, 끝날 때 되돌릴 일
export const running = new Set<ChildProcess>()
export const cleanups: (() => Promise<void>)[] = []

function track(child: ChildProcess): void {
  running.add(child)
  child.on('close', () => running.delete(child))
}

// 진입점 감싸기: Ctrl+C나 오류로 멈춰도 하위 프로세스를 끝내고 cleanups를 부름
export function runMain(main: () => Promise<void>): void {
  const finish = async () => {
    running.forEach((child) => child.kill('SIGINT'))
    for (const cleanup of cleanups.splice(0)) {
      await cleanup().catch(() => {})
    }
  }
  process.on('SIGINT', () => {
    finish().finally(() => process.exit(130))
  })
  main()
    .then(finish)
    .catch(async (error) => {
      console.error(error instanceof Error ? error.message : error)
      await finish()
      process.exit(1)
    })
}

// ---- port-forward ----

export type PortForward = {
  pod: string
  // 봇이 붙을 주소, 예: ws://localhost:9000/ws
  url: string
  // 준비된 뒤에 끊겼는지 (대상 파드가 죽거나 kubectl이 끝남)
  lost: () => boolean
  stop: () => void
}

// kubectl port-forward pod/{pod} {localPort}:{remotePort}를 띄우고 "Forwarding from" 줄이 나올 때까지 기다림
// 끊김은 kubectl 프로세스가 끝나는 것으로 알아챔 (port-forward는 대상 파드가 죽으면 같이 끝남, README)
// command: 테스트에서 kubectl 대신 다른 프로그램을 띄울 때만 줌
export function portForward(
  target: KubeTarget,
  pod: string,
  localPort: number,
  remotePort = 8080,
  command: { file: string; args: string[] } = {
    file: 'kubectl',
    args: ['--context', target.context, '-n', target.namespace, 'port-forward', `pod/${pod}`, `${localPort}:${remotePort}`],
  },
): Promise<PortForward> {
  const child = spawn(command.file, command.args, { stdio: ['ignore', 'pipe', 'pipe'] })
  track(child)
  let ready = false
  let stopped = false
  let exited = false
  let output = ''
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`port-forward ${pod} ${localPort}:${remotePort}가 ${PORT_FORWARD_TIMEOUT_MS / 1000}초 안에 준비되지 않음\n${output}`))
    }, PORT_FORWARD_TIMEOUT_MS)
    const onData = (chunk: Buffer) => {
      output += chunk.toString()
      if (!ready && output.includes('Forwarding from')) {
        ready = true
        clearTimeout(timer)
        resolve({
          pod,
          url: `ws://localhost:${localPort}/ws`,
          lost: () => exited && !stopped,
          stop: () => {
            stopped = true
            child.kill()
          },
        })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      exited = true
      if (!ready) {
        clearTimeout(timer)
        reject(new Error(`port-forward ${pod} ${localPort}:${remotePort}가 준비되기 전에 끝남 (종료 코드 ${code})\n${output}`))
      }
    })
  })
}

// ---- 하위 실행 (index.ts) ----

export type BotChild = {
  // 출력에서 text가 나올 때까지 기다림, 그 전에 끝나면 실패
  waitFor: (text: string) => Promise<void>
  done: Promise<{ code: number; resultDir: string | null }>
}

// npm run bot과 같은 실행을 하위 프로세스로 띄우고, 출력을 logFile과 화면(앞에 [label])에 남김
export function startBot(args: string[], logFile: string, label: string): BotChild {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts', ...args], {
    cwd: LOADTEST_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  track(child)
  appendFileSync(logFile, `$ npm run bot -- ${args.join(' ')}\n`)
  let output = ''
  const waiters: { text: string; resolve: () => void }[] = []
  const onData = (chunk: Buffer) => {
    const text = chunk.toString()
    output += text
    appendFileSync(logFile, text)
    for (const line of text.split('\n')) {
      if (line.trim() !== '') {
        process.stdout.write(`  [${label}] ${line}\n`)
      }
    }
    for (const waiter of [...waiters]) {
      if (output.includes(waiter.text)) {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve()
      }
    }
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const done = new Promise<{ code: number; resultDir: string | null }>((resolve) => {
    child.on('close', (code) => {
      const match = output.match(/결과 저장 · (.+)/)
      resolve({ code: code ?? 1, resultDir: match ? path.resolve(LOADTEST_DIR, match[1].trim()) : null })
    })
  })
  const waitFor = (text: string) =>
    new Promise<void>((resolve, reject) => {
      if (output.includes(text)) {
        resolve()
        return
      }
      waiters.push({ text, resolve })
      done.then(() => {
        if (waiters.some((waiter) => waiter.resolve === resolve)) {
          reject(new Error(`[${label}] "${text}"가 나오기 전에 하위 실행이 끝남`))
        }
      })
    })
  return { waitFor, done }
}

// ---- 실행 정보 (meta.json) ----

// /proc/cpuinfo의 첫 "model name" 값, 없으면 null
export function cpuModel(cpuinfo: string): string | null {
  const match = /^model name\s*:\s*(.+)$/m.exec(cpuinfo)
  return match ? match[1].trim() : null
}

// 커밋 SHA, 이미지, 파드 resources, 레플리카 수, 부하 PC(이 PC)와 클러스터 PC 사양
// kind 노드는 모두 클러스터 PC의 컨테이너라, 노드의 CPU·메모리 용량이 곧 클러스터 PC(Docker에 준 몫)의 사양임
export async function collectMeta(options: Record<string, unknown>, k: Kube): Promise<Record<string, unknown>> {
  const git = async (args: string[]) => {
    try {
      return (await execFileAsync('git', args, { cwd: LOADTEST_DIR })).stdout.trim()
    } catch {
      return null
    }
  }
  const images: Record<string, unknown> = {}
  for (const app of ['editor', 'snapshot-worker', 'haproxy', 'redis', 'minio']) {
    try {
      images[app] = (await k.pods(app)).map((pod) => ({
        pod: pod.name,
        image: pod.image,
        imageId: pod.imageId,
        resources: pod.resources,
      }))
    } catch {
      images[app] = null
    }
  }
  let nodes: unknown = null
  try {
    nodes = JSON.parse(await k.run(['get', 'nodes', '-o', 'json'])).items.map((node: any) => ({
      name: node.metadata.name,
      cpu: node.status.capacity?.cpu ?? null,
      memory: node.status.capacity?.memory ?? null,
      os: node.status.nodeInfo?.osImage ?? null,
      kernel: node.status.nodeInfo?.kernelVersion ?? null,
    }))
  } catch {
    nodes = null
  }
  // 클러스터 PC의 CPU 모델: 쿠버네티스는 알려 주지 않으므로 편집 서버 파드 안에서 /proc/cpuinfo를 읽음 (호스트 CPU가 보임)
  let clusterCpu: string | null = null
  try {
    const [pod] = (await k.pods('editor')).filter((info) => info.ready)
    clusterCpu = pod ? cpuModel(await k.run(['exec', pod.name, '--', 'cat', '/proc/cpuinfo'])) : null
  } catch {
    clusterCpu = null
  }
  const cpus = os.cpus()
  return {
    options,
    git: { commit: await git(['rev-parse', 'HEAD']), dirty: ((await git(['status', '--porcelain'])) ?? '') !== '' },
    images,
    replicas: { editor: await k.replicas('editor') },
    loadPc: {
      cpu: cpus[0]?.model ?? null,
      cores: cpus.length,
      memoryGb: Math.round(os.totalmem() / 1024 ** 3),
      platform: `${os.platform()} ${os.release()}`,
      node: process.version,
    },
    clusterPc: { cpu: clusterCpu, nodes },
  }
}
