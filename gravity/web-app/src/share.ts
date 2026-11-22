// Результаты заездов и «Поделиться»: всё необязательно и только при сети. Без сети игра работает как есть,
// а результаты ждут в очереди localStorage и уходят при следующем открытии с интернетом.
//
// Сервер (../backend) проверяет подпись initData, ведёт рейтинг и сам собирает текст поста, поэтому
// время в ленте нельзя подставить из консоли. Публикует человек: shareToFeed спрашивает подтверждение.

type WebAppSdk = {
  initData: string
  initDataUnsafe?: { user?: { first_name?: string; username?: string } }
  ready: () => void
  expand: () => void
  shareToFeed?: (text: string, callback?: (status: string) => void) => void
}

export type FinishResult = {
  level: number // 0 Easy, 1 Medium, 2 Pro
  track: number // 0..9
  league: number // 0..3 (100cc … 325cc)
  timeMs: number
  attempts?: number // с какой попытки проехал
  title: string // название трассы — только для подписи
}

type SyncedResponse = {
  key: string
  rank: number | null
  total: number
  newRecord: boolean
  shareText: string
}

const QUEUE_KEY = 'gd_result_queue'
const API = 'api'

function getSdk(): WebAppSdk | null {
  const w = window as unknown as { VVelcom?: { WebApp?: WebAppSdk }; Telegram?: { WebApp?: WebAppSdk } }
  return w.VVelcom?.WebApp ?? w.Telegram?.WebApp ?? null
}

/** Ник человека в мессенджере (username, иначе имя) — только если игра открыта из приложения. */
export function getPlayerNick(): string | null {
  const user = getSdk()?.initDataUnsafe?.user
  const nick = user?.username || user?.first_name
  return nick ? nick : null
}

function canSync(): boolean {
  const sdk = getSdk()
  return Boolean(sdk && sdk.initData && navigator.onLine)
}

function resultKey(r: FinishResult): string {
  return `${r.level}-${r.track}-${r.league}`
}

async function api(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sdk = getSdk()
  const response = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, initData: sdk?.initData }),
  })
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>
  if (!response.ok) {
    throw Object.assign(new Error(String(data.error ?? 'http')), { status: response.status })
  }
  return data
}

function readQueue(): FinishResult[] {
  try {
    const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]') as unknown
    return Array.isArray(raw) ? (raw as FinishResult[]) : []
  } catch {
    return []
  }
}

function writeQueue(queue: FinishResult[]): void {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(queue.slice(-30)))
  } catch {
    // нет места или localStorage недоступен — результат просто не сохранится
  }
}

export class SharePanel {
  private readonly panel: HTMLDivElement
  private readonly note: HTMLSpanElement
  private readonly feedButton: HTMLButtonElement
  private readonly chatButton: HTMLButtonElement
  private current: FinishResult | null = null
  private shared: SyncedResponse | null = null
  private flushing = false
  private timer: number | undefined
  private onLayout: () => void

  constructor(root: HTMLElement, before: Element | null, onLayout: () => void) {
    this.onLayout = onLayout
    this.panel = document.createElement('div')
    this.panel.className = 'share-panel'
    this.panel.hidden = true

    const title = document.createElement('div')
    title.className = 'share-title'
    title.textContent = '🏁 Твой результат'
    this.note = document.createElement('div')
    this.note.className = 'share-note'
    this.feedButton = this.makeButton('📣 Поделиться в ленте')
    this.chatButton = this.makeButton('💬 Отправить в чат')

    this.feedButton.addEventListener('click', () => this.shareToFeed())
    this.chatButton.addEventListener('click', () => void this.sendCard())

    const buttons = document.createElement('div')
    buttons.className = 'share-buttons'
    buttons.append(this.feedButton, this.chatButton)
    this.panel.append(title, this.note, buttons)
    root.insertBefore(this.panel, before)

    window.addEventListener('online', () => this.flush())
    window.addEventListener('wa-ready', () => {
      getSdk()?.ready()
      getSdk()?.expand()
      this.flush()
    })
    getSdk()?.ready()
    getSdk()?.expand()
    this.flush()
  }

  private makeButton(text: string): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text
    button.hidden = true
    return button
  }

  private show(note: string): void {
    const wasHidden = this.panel.hidden
    this.panel.hidden = false
    this.note.textContent = note
    if (wasHidden) this.onLayout()
  }

  /** Короткое сообщение на панели (само скрывается). */
  private flash(note: string): void {
    window.clearTimeout(this.timer)
    this.current = null
    this.shared = null
    this.feedButton.hidden = true
    this.chatButton.hidden = true
    this.show(note)
    this.timer = window.setTimeout(() => this.hide(), 4000)
  }

  /** «Highscore» в меню: бот присылает в чат топ-10 игроков этой трассы и мотоцикла. Рекорды хранит сервер. */
  async sendTopToChat(track: { level: number; track: number; league: number; title: string }): Promise<void> {
    if (!canSync()) {
      this.flash('Топ-10 приходит в чат с ботом — нужна сеть')
      return
    }
    this.flash('Отправляю топ-10 в чат с ботом…')
    try {
      await api('top-chat', track)
      this.flash('Топ-10 отправлен в чат с ботом ✓')
    } catch {
      this.flash('Не удалось отправить топ-10')
    }
  }

  /** Спрятать панель (новый заезд или выход из меню финиша). */
  hide(): void {
    window.clearTimeout(this.timer)
    this.current = null
    this.shared = null
    if (!this.panel.hidden) {
      this.panel.hidden = true
      this.feedButton.hidden = true
      this.chatButton.hidden = true
      this.onLayout()
    }
  }

  isVisibleFor(): boolean {
    return !this.panel.hidden
  }

  onFinish(result: FinishResult): void {
    window.clearTimeout(this.timer)
    this.current = result
    this.shared = null
    this.feedButton.hidden = true
    this.chatButton.hidden = true
    const queue = readQueue()
    queue.push(result)
    writeQueue(queue)
    this.show(canSync() ? 'Сохраняю результат…' : 'Результат сохранится, когда появится сеть')
    this.flush()
  }

  /** Отправляет накопленные результаты по очереди. 422/400 — сервер их не примет, выбрасываем; остальное повторим позже. */
  private flush(): void {
    if (this.flushing || !canSync()) return
    if (readQueue().length === 0) return
    this.flushing = true
    const next = (): void => {
      const item = readQueue()[0]
      if (!item) {
        this.flushing = false
        return
      }
      api('result', { level: item.level, track: item.track, league: item.league, time: item.timeMs / 1000, attempts: item.attempts, title: item.title })
        .then((resp) => {
          writeQueue(readQueue().slice(1))
          this.onSynced(item, resp)
          next()
        })
        .catch((error: { status?: number }) => {
          if (error.status === 422 || error.status === 400) {
            writeQueue(readQueue().slice(1))
            next()
          } else {
            this.flushing = false
          }
        })
    }
    next()
  }

  private onSynced(item: FinishResult, resp: Record<string, unknown>): void {
    if (!this.current || resultKey(this.current) !== resultKey(item) || this.current.timeMs !== item.timeMs) return
    this.shared = {
      key: resultKey(item),
      rank: typeof resp.rank === 'number' ? resp.rank : null,
      total: Number(resp.total ?? 0),
      newRecord: Boolean(resp.newRecord),
      shareText: String(resp.shareText ?? ''),
    }
    const place = this.shared.rank ? `Место №${this.shared.rank} из ${this.shared.total}` : 'Результат сохранён'
    const tries = item.attempts && item.attempts > 0 ? ` · с ${item.attempts}-й попытки` : ''
    const time = `⏱ ${(item.timeMs / 1000).toFixed(2)} с`
    this.show(`${time}${tries}
${place}${this.shared.newRecord ? ' · новый рекорд!' : ''}`)
    this.feedButton.hidden = typeof getSdk()?.shareToFeed !== 'function'
    this.chatButton.hidden = false
  }

  private shareToFeed(): void {
    const sdk = getSdk()
    if (!this.shared || !sdk || typeof sdk.shareToFeed !== 'function') return
    sdk.shareToFeed(this.shared.shareText, (status) => {
      this.note.textContent =
        status === 'published' ? 'Опубликовано в ленте ✓' : status === 'cancelled' ? 'Отменено' : 'Не удалось опубликовать'
    })
  }

  /** Бот присылает карточку с кнопками «в ленту» / «в чат». Сам он ничего не публикует. */
  private async sendCard(): Promise<void> {
    if (!this.current || !this.shared || !canSync()) {
      this.note.textContent = 'Нужна сеть'
      return
    }
    this.chatButton.disabled = true
    try {
      await api('card', { level: this.current.level, track: this.current.track, league: this.current.league })
      this.note.textContent = 'Карточка пришла в чат с ботом ✓ Открой его и нажми «В ленту» или «В чат»'
    } catch {
      this.note.textContent = 'Не удалось отправить карточку'
    } finally {
      this.chatButton.disabled = false
    }
  }
}
