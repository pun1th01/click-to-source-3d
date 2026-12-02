import type * as THREE from "three";
import { h, icon, ICONS } from "./dom.js";
import type { Discovery } from "./discovery.js";
import { freezer } from "./freeze.js";

/**
 * Playing the scene like a video: pause it, step it, and go back and forward in time.
 *
 * An app's own code can't be run backwards: its variables, timers and physics only go
 * forward. So going back is a replay. While the scene plays, what it looks like is
 * recorded every frame (each object's position, rotation, scale and visibility, and
 * small InstancedMeshes' instances) for the last few seconds. While paused, any of
 * those frames can be shown again. Playing puts every object back exactly as the app
 * left it, so the app goes on from where it really was, untouched by the replay.
 *
 * Forward goes as far as now, through what was recorded, and then a frame at a time
 * by running the app: what hasn't happened yet can't be shown.
 */

/** How much of the past is kept. */
export const HISTORY_SECONDS = 10;
/** How far the seek buttons and arrow keys jump. One second barely showed a change. */
export const SEEK_SECONDS = 2;
/** A scene with more objects than this isn't recorded: copying it every frame would slow the app. */
const MAX_OBJECTS = 5000;
/** An InstancedMesh with more instances than this keeps its first frame only. */
const MAX_RECORDED_INSTANCES = 256;
/**
 * Most values kept, in objects' changes. A scene where much moves every frame keeps
 * less than the full history rather than using a lot of memory: about 10 MB at most.
 */
const MAX_ENTRIES = 100_000;
/** Position, quaternion, scale, visible. */
const VALUES = 11;

type Track = {
  /** Frame numbers at which the object's values changed, oldest first. */
  frames: number[];
  values: Float32Array[];
  /** The first frame it was in the scene. Before that it is hidden in a replay. */
  firstFrame: number;
  lastSeen: number;
  instances?: { frames: number[]; arrays: Float32Array[]; version: number };
};

const scratch = new Float32Array(VALUES);

function read(object: THREE.Object3D, into: Float32Array): void {
  const { position: p, quaternion: q, scale: s } = object;
  into[0] = p.x;
  into[1] = p.y;
  into[2] = p.z;
  into[3] = q.x;
  into[4] = q.y;
  into[5] = q.z;
  into[6] = q.w;
  into[7] = s.x;
  into[8] = s.y;
  into[9] = s.z;
  into[10] = object.visible ? 1 : 0;
}

function same(a: Float32Array, b: Float32Array): boolean {
  for (let index = 0; index < VALUES; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

/** The last index whose frame is at or before `frame`, or -1. */
function atOrBefore(frames: number[], frame: number): number {
  let low = 0;
  let high = frames.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (frames[middle] <= frame) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** What the scene looked like, frame by frame, for the last few seconds. */
export class Recorder {
  private readonly times: number[] = [];
  /** The frame number of times[0]. */
  private first = 0;
  private next = 0;
  private readonly tracks = new Map<THREE.Object3D, Track>();
  /** Values kept, counted in objects' changes (an instance array counts as many). */
  private entries = 0;
  /** Why the scene isn't being recorded, when it isn't. */
  unavailable: string | null = null;
  /** Frames since a too-big scene was last looked at. */
  private skipped = 0;
  /** Reused every frame, so recording makes no garbage of its own. */
  private readonly visit: THREE.Object3D[] = [];
  private readonly stack: THREE.Object3D[] = [];

  /**
   * The scene's objects, cameras left out (one is left where the developer moves it,
   * so looking around while paused stays). Null as soon as there are more than can be
   * recorded: a huge scene isn't walked to the end.
   */
  private collect(scene: THREE.Object3D): THREE.Object3D[] | null {
    const objects = this.visit;
    const stack = this.stack;
    objects.length = 0;
    stack.length = 0;
    stack.push(scene);
    while (stack.length > 0) {
      const object = stack.pop()!;
      if (!(object as THREE.Camera).isCamera) {
        objects.push(object);
        if (objects.length > MAX_OBJECTS) {
          stack.length = 0;
          return null;
        }
      }
      for (const child of object.children) {
        stack.push(child);
      }
    }
    return objects;
  }

  /** The oldest frame kept, and the newest. */
  get oldest(): number {
    return this.first;
  }

  get newest(): number {
    return this.next - 1;
  }

  get frames(): number {
    return this.times.length;
  }

  /** When a frame was drawn, in milliseconds. */
  timeOf(frame: number): number {
    return this.times[Math.min(this.times.length - 1, Math.max(0, frame - this.first))] ?? 0;
  }

  /** The frame drawn at or just before a time. */
  frameAt(time: number): number {
    let index = this.times.length - 1;
    while (index > 0 && this.times[index] > time) {
      index--;
    }
    return this.first + Math.max(0, index);
  }

  /** Records the scene as the app just drew it. */
  record(scene: THREE.Object3D, now = performance.now()): void {
    // A scene found too big is looked at again only now and then (about once a second),
    // not walked in full every frame for nothing.
    if (this.unavailable !== null && this.skipped++ % 60 !== 0) {
      return;
    }
    const objects = this.collect(scene);
    if (objects === null) {
      this.unavailable = `The scene has over ${MAX_OBJECTS.toLocaleString("en-US")} objects, too many to record every frame without slowing it. Pause and step still work.`;
      this.tracks.clear();
      this.times.length = 0;
      this.entries = 0;
      this.first = this.next;
      return;
    }
    this.unavailable = null;
    this.skipped = 0;

    const frame = this.next++;
    if (this.times.length === 0) {
      this.first = frame;
    }
    this.times.push(now);

    for (const object of objects) {
      let track = this.tracks.get(object);
      if (!track) {
        track = { frames: [], values: [], firstFrame: frame, lastSeen: frame };
        this.tracks.set(object, track);
      }
      track.lastSeen = frame;
      read(object, scratch);
      const last = track.values[track.values.length - 1];
      if (!last || !same(last, scratch)) {
        track.frames.push(frame);
        track.values.push(scratch.slice());
        this.entries++;
      }

      const instanced = object as THREE.InstancedMesh;
      if (instanced.isInstancedMesh && instanced.instanceMatrix) {
        const attribute = instanced.instanceMatrix;
        track.instances ??= { frames: [], arrays: [], version: -1 };
        const recordable = instanced.count <= MAX_RECORDED_INSTANCES || track.instances.frames.length === 0;
        if (attribute.version !== track.instances.version && recordable) {
          track.instances.version = attribute.version;
          track.instances.frames.push(frame);
          track.instances.arrays.push(new Float32Array(attribute.array as Float32Array));
          this.entries += Math.ceil(attribute.array.length / VALUES);
        }
      }
    }

    // Nothing of the scene held between frames.
    objects.length = 0;

    // Forget what is older than the history, now and then rather than every frame.
    if (frame % 30 === 0 || this.entries > MAX_ENTRIES * 1.5) {
      this.trim(now);
    }
  }

  private trim(now: number): void {
    let drop = 0;
    while (drop < this.times.length - 1 && now - this.times[drop] > HISTORY_SECONDS * 1000) {
      drop++;
    }
    if (this.entries > MAX_ENTRIES) {
      // Too much kept: a shorter history, oldest first, roughly in proportion.
      const share = Math.ceil(this.times.length * (1 - MAX_ENTRIES / this.entries));
      drop = Math.min(this.times.length - 1, Math.max(drop, share));
    }
    this.times.splice(0, drop);
    this.first += drop;

    this.entries = 0;
    for (const [object, track] of this.tracks) {
      if (track.lastSeen < this.first) {
        // Gone from the scene for the whole history.
        this.tracks.delete(object);
        continue;
      }
      // Keep the last change before the oldest frame: it is that frame's value.
      const keep = Math.max(0, atOrBefore(track.frames, this.first));
      track.frames.splice(0, keep);
      track.values.splice(0, keep);
      if (track.instances) {
        const instancesKeep = Math.max(0, atOrBefore(track.instances.frames, this.first));
        track.instances.frames.splice(0, instancesKeep);
        track.instances.arrays.splice(0, instancesKeep);
        for (const array of track.instances.arrays) {
          this.entries += Math.ceil(array.length / VALUES);
        }
      }
      this.entries += track.values.length;
    }
  }

  /** Makes the scene look as it did at a frame. The newest frame is how the app left it. */
  show(frame: number): void {
    for (const [object, track] of this.tracks) {
      const index = atOrBefore(track.frames, frame);
      if (index < 0 || frame < track.firstFrame) {
        // Not there yet at that moment.
        object.visible = false;
        continue;
      }
      const values = track.values[index];
      object.position.set(values[0], values[1], values[2]);
      object.quaternion.set(values[3], values[4], values[5], values[6]);
      object.scale.set(values[7], values[8], values[9]);
      object.visible = values[10] > 0.5;
      if (!object.matrixAutoUpdate) {
        object.updateMatrix();
      }

      const instances = track.instances;
      const instanced = object as THREE.InstancedMesh;
      if (instances && instanced.instanceMatrix) {
        const at = atOrBefore(instances.frames, frame);
        const array = instances.arrays[at < 0 ? 0 : at];
        if (array && array.length === instanced.instanceMatrix.array.length) {
          (instanced.instanceMatrix.array as Float32Array).set(array);
          instanced.instanceMatrix.needsUpdate = true;
          // The version moved because of the replay, not the app.
          instances.version = instanced.instanceMatrix.version;
        }
      }
    }
  }
}

/** A short time: "2.4 s". */
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * The player: a pause button on the canvas while the scene plays, and while it is
 * paused a bar like a video's, to step and seek through what was recorded.
 */
export class Player {
  readonly recorder = new Recorder();
  readonly element: HTMLElement;
  /** The frame on screen while paused, or null for now: the app's own state. */
  private playhead: number | null = null;
  /** True while a replayed frame is being drawn, so it isn't recorded. */
  private replaying = false;

  private readonly playButton: HTMLButtonElement;
  private readonly controls: HTMLElement;
  private readonly timeline: HTMLInputElement;
  private readonly label: HTMLElement;
  private readonly buttons: Record<"back" | "backFrame" | "forwardFrame" | "forward", HTMLButtonElement>;

  constructor(
    private readonly discovery: Discovery,
    private readonly onChange: () => void
  ) {
    const button = (action: string, paths: string[], label: string, onClick: () => void) =>
      h(
        "button",
        {
          class: "player-button",
          title: label,
          attrs: { type: "button", "aria-label": label, "data-cts-action": action },
          on: { click: onClick },
        },
        [icon(paths)]
      );

    this.playButton = button("play", ICONS.pause, "Pause the scene", () => this.togglePlay());
    this.buttons = {
      back: button("seek-back", ICONS.back, `Back ${SEEK_SECONDS} seconds (←)`, () => this.seekBy(-SEEK_SECONDS)),
      backFrame: button("frame-back", ICONS.frameBack, "Back one frame (,)", () => this.stepBy(-1)),
      forwardFrame: button("step-frame", ICONS.step, "Forward one frame (.)", () => this.stepBy(1)),
      forward: button("seek-forward", ICONS.forward, `Forward ${SEEK_SECONDS} seconds (→)`, () => this.seekBy(SEEK_SECONDS)),
    };
    this.timeline = h("input", {
      class: "timeline",
      attrs: { type: "range", min: "0", max: "0", step: "1", "aria-label": "Time in the recording", "data-cts-timeline": "" },
    });
    this.timeline.addEventListener("input", () => this.seek(Number(this.timeline.value)));
    this.label = h("span", { class: "player-time mono", attrs: { "data-cts-player-time": "" } });

    this.controls = h("div", { class: "player-controls" }, [
      this.buttons.back,
      this.buttons.backFrame,
      this.buttons.forwardFrame,
      this.buttons.forward,
      this.timeline,
      this.label,
    ]);
    this.element = h("div", { class: "player", attrs: { "data-cts-player": "" } }, [this.playButton, this.controls]);

    // Recorded once per frame the app draws: not the inspector's redraws while paused,
    // and not a replay. After the app's frame code has finished, since one frame can
    // render several times (post-processing passes).
    let pending = false;
    discovery.onFrame((view) => {
      if (pending || this.replaying || !freezer.running || view !== this.discovery.primary()) {
        return;
      }
      pending = true;
      queueMicrotask(() => {
        pending = false;
        const scene = view.scene();
        if (!scene) {
          return;
        }
        this.recorder.record(scene);
        if (freezer.frozen) {
          // A frame stepped forward from now: now moved on.
          this.playhead = null;
          this.render();
          this.onChange();
        }
      });
    });
    freezer.onChange(() => {
      if (freezer.frozen) {
        this.playhead = null;
      }
      this.render();
    });
    // Resizing clears the canvas, and a paused app won't draw it again. After the app's
    // own resize handler has sized it, the frame on screen is drawn once more.
    window.addEventListener("resize", () => {
      if (freezer.frozen) {
        setTimeout(() => this.draw(this.playhead), 0);
      }
    });
    this.render();
  }

  get paused(): boolean {
    return freezer.frozen;
  }

  /** Whether a replay is on screen rather than the app's own state. */
  get replayingPast(): boolean {
    return this.playhead !== null && this.playhead !== this.recorder.newest;
  }

  togglePlay(): void {
    if (freezer.frozen) {
      this.play();
    } else {
      freezer.freeze();
    }
  }

  /** Plays on, from where the app really was. */
  play(): void {
    if (this.replayingPast) {
      this.draw(this.recorder.newest);
    }
    this.playhead = null;
    freezer.resume();
  }

  /** Back or forward through what was recorded, in seconds. Forward stops at now. */
  seekBy(secondsBy: number): void {
    if (!freezer.frozen) {
      freezer.freeze();
    }
    const from = this.playhead ?? this.recorder.newest;
    this.seek(this.recorder.frameAt(this.recorder.timeOf(from) + secondsBy * 1000));
  }

  /**
   * One frame back or forward. Back is a replay. Forward is a replay until now, and
   * from now runs the app for one frame.
   */
  stepBy(frames: number): void {
    if (!freezer.frozen) {
      freezer.freeze();
      return;
    }
    const from = this.playhead ?? this.recorder.newest;
    if (frames > 0 && from >= this.recorder.newest) {
      freezer.step();
      return;
    }
    this.seek(from + frames);
  }

  /** Shows a recorded frame. */
  seek(frame: number): void {
    if (this.recorder.frames === 0) {
      return;
    }
    const target = Math.min(this.recorder.newest, Math.max(this.recorder.oldest, Math.round(frame)));
    this.draw(target);
    this.playhead = target === this.recorder.newest ? null : target;
    this.render();
    this.onChange();
  }

  /** Draws a recorded frame, or with null, the scene as it stands. */
  private draw(frame: number | null): void {
    if (frame !== null) {
      this.recorder.show(frame);
    }
    const view = this.discovery.primary();
    this.replaying = true;
    try {
      view?.drawNow();
    } finally {
      this.replaying = false;
    }
  }

  /** Keys while paused, as a video player has them. Returns whether a key was used. */
  key(event: KeyboardEvent): boolean {
    if (!freezer.frozen || event.altKey || event.ctrlKey || event.metaKey || !this.discovery.primary()) {
      return false;
    }
    switch (event.key) {
      case "ArrowLeft":
        this.seekBy(-SEEK_SECONDS);
        return true;
      case "ArrowRight":
        this.seekBy(SEEK_SECONDS);
        return true;
      case ",":
        this.stepBy(-1);
        return true;
      case ".":
        this.stepBy(1);
        return true;
      case "k":
      case "K":
      case " ":
        this.play();
        return true;
      default:
        return false;
    }
  }

  /** Brings the bar up to date. */
  render(): void {
    const paused = freezer.frozen;
    this.element.classList.toggle("paused", paused);
    this.playButton.replaceChildren(icon(paused ? ICONS.play : ICONS.pause));
    const playLabel = paused ? "Play (K)" : "Pause the scene";
    this.playButton.title = playLabel;
    this.playButton.setAttribute("aria-label", paused ? "Play the scene" : "Pause the scene");
    this.playButton.setAttribute("aria-pressed", String(paused));
    this.controls.hidden = !paused;
    if (!paused) {
      return;
    }

    const recorder = this.recorder;
    const at = this.playhead ?? recorder.newest;
    const canReplay = recorder.unavailable === null && recorder.frames > 1;
    this.timeline.min = String(recorder.oldest);
    this.timeline.max = String(Math.max(recorder.oldest, recorder.newest));
    this.timeline.value = String(at);
    this.timeline.disabled = !canReplay;
    this.timeline.title = canReplay
      ? `The last ${seconds(recorder.timeOf(recorder.newest) - recorder.timeOf(recorder.oldest))}, recorded as it played`
      : (recorder.unavailable ?? "Nothing recorded yet: play the scene for a moment");
    this.buttons.back.disabled = !canReplay || at <= recorder.oldest;
    this.buttons.backFrame.disabled = !canReplay || at <= recorder.oldest;
    this.buttons.forward.disabled = !canReplay || at >= recorder.newest;
    const behind = recorder.timeOf(recorder.newest) - recorder.timeOf(at);
    this.label.textContent = this.playhead === null ? "now" : `−${seconds(behind)}`;
    this.element.classList.toggle("past", this.playhead !== null);
  }
}
