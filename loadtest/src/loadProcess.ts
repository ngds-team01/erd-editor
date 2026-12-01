// 부하 프로세스 하나를 띄우고 제어 (측정 프로세스 쪽)
// 측정 프로세스: 보내는 봇·받는 봇 + 정식 봇 몇 개 + 수렴 확인 (index.ts)
// 부하 프로세스: 가벼운 봇만, 측정 프로세스의 지시대로 편집 (loadWorker.ts)
// 둘은 Node의 IPC 채널(fork가 만들어 줌)로 아래 메시지를 주고받음
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ActionName } from './actions'
import type { EventLoopSummary } from './eventLoop'

// 부하 프로세스 하나에 넘기는 설정
export type LoadWorkerOptions = {
  url: string
  docId: string
  seed: number
  // 봇 1개의 초당 편집 수
  rate: number
  // 이 프로세스가 맡을 봇 번호: firstIndex부터 count개
  firstIndex: number
  count: number
  // 봇 접속 사이 간격(ms)
  rampMs: number
  // 봇 1개가 서버와 첫 동기화를 끝내야 하는 시간(ms)
  syncTimeoutMs: number
}

// 부하 프로세스 하나의 그때까지 누적 합계 (편집 중에도 받을 수 있음)
export type LoadCounts = {
  bots: number
  actions: Partial<Record<ActionName, number>>
  updatesSent: number
  // 받기만 하고 반영하지 않은 메시지 수·크기
  messagesReceived: number
  bytesReceived: number
  disconnects: number
}

// 부하 프로세스 하나의 최종 합계: 누적 합계 + 편집 구간 전체의 이벤트 루프
export type LoadStats = LoadCounts & {
  // 이 프로세스의 편집 구간 이벤트 루프 (편집을 시작하지 않고 멈췄으면 null)
  eventLoop: EventLoopSummary | null
}

// 측정 프로세스 → 부하 프로세스
// counts: 편집은 그대로 두고 지금까지의 합계만 요청 (단계 부하에서 단계 경계마다 씀)
export type ToWorker = { type: 'start' } | { type: 'counts' } | { type: 'stop' }

// 부하 프로세스 → 측정 프로세스
export type FromWorker =
  // 봇이 모두 첫 동기화를 마침
  | { type: 'ready' }
  // counts 요청에 대한 답
  | { type: 'counts'; counts: LoadCounts }
  // 편집을 멈추고 접속을 닫음, 이 메시지 뒤에 프로세스가 끝남
  | { type: 'stopped'; stats: LoadStats }
  // 준비나 멈춤 중 오류
  | { type: 'failed'; message: string }

export type LoadProcess = {
  // 봇이 모두 동기화되면 끝남, 실패하거나 프로세스가 죽으면 오류
  ready: Promise<void>
  // 편집 시작
  start: () => void
  // 편집을 멈추지 않고 지금까지의 합계를 받음
  counts: () => Promise<LoadCounts>
  // 편집을 멈추고 통계를 받음, 받은 뒤 부하 프로세스는 스스로 끝남
  stop: () => Promise<LoadStats>
  // 오류로 중간에 끝낼 때 강제 종료
  kill: () => void
}

const WORKER_PATH = fileURLToPath(new URL('./loadWorker.ts', import.meta.url))

export function startLoadProcess(options: LoadWorkerOptions): LoadProcess {
  // execArgv를 따로 주지 않으면 지금 프로세스의 것을 물려받음 → tsx로 실행 중이면 자식도 .ts를 그대로 실행
  // stdio는 물려받아 부하 프로세스의 재접속 로그가 같은 터미널에 나옴
  const child = fork(WORKER_PATH, [JSON.stringify(options)], { stdio: 'inherit' })

  // 원하는 종류의 메시지가 올 때까지 기다림, 'failed'나 프로세스 종료가 먼저 오면 오류
  // 'failed'는 기다리는 대상이 아니라 언제 오든 오류로 끝내는 신호이므로 type에서 뺌 (waitFor('failed')는 타입 오류)
  function waitFor<T extends Exclude<FromWorker['type'], 'failed'>>(type: T): Promise<Extract<FromWorker, { type: T }>> {
    return new Promise((resolve, reject) => {
      const onMessage = (message: FromWorker) => {
        if (message.type === type) {
          cleanup()
          resolve(message as Extract<FromWorker, { type: T }>)
        } else if (message.type === 'failed') {
          cleanup()
          reject(new Error(`부하 프로세스(봇 ${options.firstIndex}~): ${message.message}`))
        }
      }
      const onExit = (code: number | null) => {
        cleanup()
        reject(new Error(`부하 프로세스(봇 ${options.firstIndex}~)가 ${type} 전에 끝났습니다 (code ${code})`))
      }
      const cleanup = () => {
        child.off('message', onMessage)
        child.off('exit', onExit)
      }
      child.on('message', onMessage)
      child.on('exit', onExit)
    })
  }

  const send = (message: ToWorker) => child.send(message)
  const ready = waitFor('ready').then(() => undefined)
  // ready를 기다리기 전에 실패하면 처리되지 않은 Promise 오류가 나므로, 여기서 한 번 붙잡아 둠 (부르는 쪽은 그대로 오류를 받음)
  ready.catch(() => {})

  return {
    ready,
    start: () => send({ type: 'start' }),
    // 기다리기를 먼저 걸고 요청을 보냄 (답이 먼저 와서 놓치지 않게, stop도 같음)
    // 요청이 겹치면 먼저 온 답 하나를 함께 받음: 둘 다 요청 뒤의 합계이므로 문제없음
    counts: async () => {
      // 이미 끝난 프로세스는 exit가 다시 오지 않아 waitFor가 끝나지 않으므로 먼저 막음
      if (!child.connected) {
        throw new Error(`부하 프로세스(봇 ${options.firstIndex}~)가 이미 끝나 합계를 받을 수 없습니다`)
      }
      const reply = waitFor('counts')
      // 프로세스가 막 끝나는 중이면 connected가 아직 true여도 보내기가 실패함 (EPIPE)
      // 콜백을 주면 그 실패가 잡히지 않은 'error'로 던져지지 않고 여기로 옴 → 오류로 돌려줌
      // (그때 reply는 프로세스 종료로 곧 실패하므로, 처리되지 않은 오류가 되지 않게 붙잡아 둠)
      reply.catch(() => {})
      await new Promise<void>((resolve, reject) => {
        child.send({ type: 'counts' } satisfies ToWorker, (error) =>
          error
            ? reject(new Error(`부하 프로세스(봇 ${options.firstIndex}~)에 합계를 요청하지 못했습니다: ${error.message}`))
            : resolve(),
        )
      })
      return (await reply).counts
    },
    stop: async () => {
      const stopped = waitFor('stopped')
      send({ type: 'stop' })
      return (await stopped).stats
    },
    kill: () => {
      if (child.exitCode === null) {
        child.kill()
      }
    },
  }
}
