/**
 * Freezing the app's animation, so a moving object can be looked at where it is.
 *
 * Animation in a browser is a loop of requestAnimationFrame: three's
 * setAnimationLoop and React Three Fiber's own loop are both built on it. While
 * frozen, the app's requests for a frame are held instead of passed on, so nothing
 * runs and nothing moves. Step lets the held ones run once, for exactly one frame.
 * Unfreezing hands them all back.
 *
 * The inspector's own frames don't go through this: its hover and its panel keep
 * working while the app is frozen.
 *
 * Two things carry on regardless: timers (setInterval, setTimeout), and the clock.
 * An animation that follows the clock, as most do through `clock.getElapsedTime()`,
 * jumps ahead when it runs again, by however long it was frozen.
 */

type Callback = (time: number) => void;

const global = globalThis as typeof globalThis & {
  requestAnimationFrame?: (callback: Callback) => number;
  cancelAnimationFrame?: (id: number) => void;
};

/** The browser's own, before any of this. */
const nativeRequest = global.requestAnimationFrame?.bind(globalThis);
const nativeCancel = global.cancelAnimationFrame?.bind(globalThis);

/** A frame for the inspector itself, which runs whether or not the app is frozen. */
export function nativeFrame(callback: Callback): number {
  return nativeRequest ? nativeRequest(callback) : (setTimeout(() => callback(performance.now()), 16) as unknown as number);
}

export function cancelNativeFrame(id: number): void {
  if (nativeCancel) {
    nativeCancel(id);
  } else {
    clearTimeout(id);
  }
}

export class SceneFreezer {
  private frozenNow = false;
  /** The app's requests held while frozen, by the id it was given. Negative, so never a browser's. */
  private readonly held = new Map<number, Callback>();
  private nextId = -1;
  /**
   * Steps asked for before the app had asked for its next frame: each gives one frame
   * when it does. Two quick clicks are two frames, however slow the frames are.
   */
  private stepsOwed = 0;
  /** Requests let through for the frame now being stepped, so one step is one frame. */
  private stepping = false;
  private installed = false;
  private readonly listeners = new Set<() => void>();

  get frozen(): boolean {
    return this.frozenNow;
  }

  /** Whether the app's own frame code may be running now: playing, or a frame being stepped. */
  get running(): boolean {
    return !this.frozenNow || this.stepping;
  }

  /** Whether it can freeze anything: only once it has taken over the page's frames. */
  get available(): boolean {
    return this.installed;
  }

  /** Takes over requestAnimationFrame for the page. Once, before the app's code runs. */
  install(): void {
    if (this.installed || !nativeRequest || !nativeCancel) {
      return;
    }
    this.installed = true;
    global.requestAnimationFrame = (callback: Callback) => {
      if (!this.frozenNow) {
        return nativeRequest(callback);
      }
      if (this.stepsOwed > 0 && !this.stepping) {
        this.stepsOwed--;
        return this.stepOnce([callback])[0];
      }
      const id = this.nextId--;
      this.held.set(id, callback);
      return id;
    };
    global.cancelAnimationFrame = (id: number) => {
      if (!this.held.delete(id)) {
        nativeCancel(id);
      }
    };
  }

  freeze(): void {
    if (this.frozenNow || !this.installed) {
      return;
    }
    this.frozenNow = true;
    this.changed();
  }

  /** Lets the app run again, from where it was. */
  resume(): void {
    if (!this.frozenNow) {
      return;
    }
    this.frozenNow = false;
    this.stepsOwed = 0;
    this.stepping = false;
    this.release();
    this.changed();
  }

  /**
   * One frame: what the app was waiting to run runs once. Whatever it asks for next
   * is held again, since the scene is still frozen.
   */
  step(): void {
    if (!this.frozenNow) {
      return;
    }
    if (this.held.size === 0 || this.stepping) {
      this.stepsOwed++;
      return;
    }
    const callbacks = [...this.held.values()];
    this.held.clear();
    this.stepOnce(callbacks);
  }

  /** Runs callbacks in the next frame, holding again whatever they ask for. */
  private stepOnce(callbacks: Callback[]): number[] {
    this.stepping = true;
    let left = callbacks.length;
    return callbacks.map((callback) =>
      nativeRequest!((time) => {
        try {
          callback(time);
        } finally {
          left--;
          if (left === 0) {
            this.stepping = false;
            // A step asked for while this frame waited: the next frame, now held.
            if (this.stepsOwed > 0 && this.held.size > 0) {
              this.stepsOwed--;
              const next = [...this.held.values()];
              this.held.clear();
              this.stepOnce(next);
            }
          }
        }
      })
    );
  }

  /** How many of the app's frames are waiting. */
  get waiting(): number {
    return this.held.size;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private release(): void {
    const callbacks = [...this.held.values()];
    this.held.clear();
    for (const callback of callbacks) {
      nativeRequest!(callback);
    }
  }

  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** The page's one freezer. */
export const freezer = new SceneFreezer();
