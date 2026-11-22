type TouchControlsHandlers = {
  keyPressed: (keyCode: number) => void
  keyReleased: (keyCode: number) => void
  back: () => void
}

// Нижняя панель вертикального экрана, она меняется по режиму.
// В заезде: слева газ и тормоз, справа круглые стрелки наклона назад и вперёд.
// В меню: слева OK и «Назад», справа круглые стрелки вверх и вниз (пункты ещё и нажимаются пальцем прямо на экране).
// Коды клавиш те же, что у стрелок оригинала: 1 — вверх, 6 — вниз, 2 — влево, 5 — вправо, 8 — OK.
export class TouchControls {
  private readonly container: HTMLDivElement
  private readonly menuButton: HTMLButtonElement
  private readonly menuBackButton: HTMLButtonElement
  private readonly handlers: TouchControlsHandlers

  constructor(root: HTMLElement, handlers: TouchControlsHandlers) {
    this.handlers = handlers
    this.container = document.createElement('div')
    this.container.className = 'touch-controls'
    this.container.addEventListener('contextmenu', (event) => event.preventDefault())

    const gameBar = this.addBar('touch-bar touch-bar-game')
    const gameLeft = this.addGroup(gameBar)
    const gameRight = this.addGroup(gameBar)
    this.addKey(gameLeft, 'touch-gas', 'Газ', 'Газ', 1)
    this.addKey(gameLeft, 'touch-brake', 'Тормоз', 'Тормоз', 6)
    this.addKey(gameRight, 'touch-lean-back', '', 'Наклон назад', 2)
    this.addKey(gameRight, 'touch-lean-forward', '', 'Наклон вперёд', 5)

    const menuBar = this.addBar('touch-bar touch-bar-menu')
    const menuLeft = this.addGroup(menuBar)
    const menuRight = this.addGroup(menuBar)
    this.addKey(menuLeft, 'touch-ok', 'OK', 'Выбрать', 8)
    this.menuBackButton = this.addKey(menuLeft, 'touch-menu-back', 'Назад', 'Назад', null)
    this.addKey(menuRight, 'touch-up', '', 'Вверх', 1)
    this.addKey(menuRight, 'touch-down', '', 'Вниз', 6)

    // «Меню» вверху экрана — только в заезде (в меню «Назад» есть внизу).
    this.menuButton = document.createElement('button')
    this.menuButton.type = 'button'
    this.menuButton.className = 'touch-menu'
    this.menuButton.textContent = 'Меню'
    this.menuButton.setAttribute('aria-label', 'Меню')
    this.menuButton.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      handlers.back()
    })

    root.append(this.menuButton, this.container)
  }

  update(isInMenu: boolean, isBackAvailable: boolean): void {
    const className = `touch-controls${isInMenu ? ' in-menu' : ''}`
    if (this.container.className !== className) {
      this.container.className = className
    }
    this.menuButton.hidden = isInMenu || !isBackAvailable
    this.menuBackButton.disabled = !isBackAvailable
  }

  getHeight(): number {
    return this.container.getBoundingClientRect().height
  }

  private addBar(className: string): HTMLDivElement {
    const bar = document.createElement('div')
    bar.className = className
    this.container.append(bar)
    return bar
  }

  private addGroup(bar: HTMLElement): HTMLDivElement {
    const group = document.createElement('div')
    group.className = 'touch-group'
    bar.append(group)
    return group
  }

  // keyCode === null — кнопка «Назад»: не клавиша, а переход на уровень выше.
  private addKey(parent: HTMLElement, className: string, text: string, label: string, keyCode: number | null): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = className
    button.setAttribute('aria-label', label)
    button.textContent = text
    parent.append(button)

    button.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      button.setPointerCapture(event.pointerId)
      button.classList.add('pressed')
      if (keyCode === null) {
        this.handlers.back()
      } else {
        this.handlers.keyPressed(keyCode)
      }
    })

    const release = (): void => {
      if (!button.classList.contains('pressed')) return
      button.classList.remove('pressed')
      if (keyCode !== null) {
        this.handlers.keyReleased(keyCode)
      }
    }
    button.addEventListener('pointerup', release)
    button.addEventListener('pointercancel', release)
    button.addEventListener('lostpointercapture', release)
    return button
  }
}
