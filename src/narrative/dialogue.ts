export type DialogueChannel = 'player' | 'enemy' | 'sister'

export const TYPE_CHAR_MS = 55
export const TYPE_PAUSE_MS = 180
export const TYPE_PAUSE_CHARS = '，。、！？…—'

export interface TypingPace {
  readonly charMs: number
  /** 该字符后应停多久；null = 不停顿 */
  readonly pauseMs: (char: string) => number | null
  /** 连续都带停顿的标点（"..." / "……"）只算最后一次 */
  readonly mergeRuns: boolean
  /** 句尾标点不再拖停顿 */
  readonly skipTrailing: boolean
}

/** 游戏内对白的原有节奏：每个标点固定 180ms，含句尾与连续省略号 */
export const DEFAULT_TYPING_PACE: TypingPace = {
  charMs: TYPE_CHAR_MS,
  pauseMs: (char) => (TYPE_PAUSE_CHARS.includes(char) ? TYPE_PAUSE_MS : null),
  mergeRuns: false,
  skipTrailing: false,
}

/** 走廊独白：按说话停顿感分级，半角 "..." 也按省略号处理 */
export const CORRIDOR_TYPING_PACE: TypingPace = {
  charMs: 70,
  pauseMs: (char) => {
    if ('，、,：:'.includes(char)) return 240
    if (char === '。') return 450
    if ('！？!?'.includes(char)) return 480
    if (char === '…' || char === '.') return 700
    if (char === '—') return 320
    return null
  },
  mergeRuns: true,
  skipTrailing: true,
}

/** 每个字符的显示时长（含其后的标点停顿），下标即第 n 个字 */
export function typingDurations(text: string, pace: TypingPace = DEFAULT_TYPING_PACE): number[] {
  const chars = [...text]
  const pauses = chars.map((char) => pace.pauseMs(char))
  const hasContentAfter = (index: number): boolean => pauses.slice(index + 1).some((pause) => pause === null)
  return chars.map((_, index) => {
    const pause = pauses[index]
    if (pause === null) return pace.charMs
    if (pace.skipTrailing && !hasContentAfter(index)) return pace.charMs
    if (pace.mergeRuns && index + 1 < chars.length && pauses[index + 1] !== null) return pace.charMs
    return pace.charMs + pause
  })
}

export function typingDurationMs(text: string, pace: TypingPace = DEFAULT_TYPING_PACE): number {
  return typingDurations(text, pace).reduce((total, duration) => total + duration, 0)
}
